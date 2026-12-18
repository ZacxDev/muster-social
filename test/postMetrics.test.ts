// Post-metric reads end to end: a fake muster leases reads, the real loop
// claims them, the real Meta reader reads a fake Graph API, and the answers
// land back in the fake muster, which validates them as muster does (closed
// counter keys, measured needs a counter, unavailable carries none). No network.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { MusterClient, type PostMetricRead } from "../src/muster/client.ts";
import { PostMetricsLoop, METRICS_OFF_BACKOFF_MS } from "../src/postMetrics.ts";
import { MetaMetricsReader, facebookRef, igShortcode, insightValues } from "../src/sites/metaMetrics.ts";
import type { MetaConfig } from "../src/config.ts";
import { FakeMuster, TOKEN as MUSTER_TOKEN } from "./helpers/fakeMuster.ts";
import { FakeGraph, IG, PAGE, TOKEN, INSIGHTS_TOKEN, VERSION } from "./helpers/fakeGraph.ts";
import { tmp } from "./helpers/env.ts";

const T0 = Date.UTC(2026, 0, 5, 12, 0);
const ENV = "MUSTER_SOCIAL_TEST_INSIGHTS_TOKEN";
const clock = { t: T0 };
let m: FakeMuster;
let g: FakeGraph;
let dir: { dir: string; done: () => void };

beforeEach(async () => {
  clock.t = T0;
  m = new FakeMuster();
  m.capabilities = ["messages", "draft_checks", "post_metrics"];
  await m.start();
  g = new FakeGraph(() => clock.t);
  await g.start();
  dir = tmp("metrics-");
  mkdirSync(join(dir.dir, "secrets"), { recursive: true });
  writeFileSync(join(dir.dir, "secrets", "token"), TOKEN + "\n", { mode: 0o600 });
  process.env[ENV] = INSIGHTS_TOKEN;
});
afterEach(async () => {
  delete process.env[ENV];
  await m.stop();
  await g.stop();
  dir.done();
});

function cfg(o: { insights?: boolean } = {}): MetaConfig {
  return {
    graph_version: VERSION,
    graph_url: g.url,
    token: { file: join(dir.dir, "secrets", "token") },
    ...(o.insights === false ? {} : { insights_token: { env: ENV } }),
    media_host: { put_url: `${g.url}/admin/social/{sha256}.{ext}`, public_url: `${g.url}/social/{sha256}.{ext}`, auth_header: "X-Media-Auth" },
  };
}

function world(o: { insights?: boolean } = {}) {
  const logs: string[] = [];
  const reader = new MetaMetricsReader({
    cfg: cfg(o), now: () => clock.t, sleep: async () => undefined, stateDir: join(dir.dir, "state"),
    accounts: { instagram: IG, facebook: PAGE },
    timing: { requestTimeoutMs: 5_000, pollStepMs: 1, pollTimeoutMs: 1, rebuilds: 0, readbackTries: 1, readbackStepMs: 1, sinceSlackMs: 0, maxPages: 5 },
  });
  const client = new MusterClient({ baseUrl: m.url, token: MUSTER_TOKEN, sleep: async () => undefined, attempts: 2 });
  const loop = new PostMetricsLoop({
    claim: (n) => client.claimPostMetrics(n), answer: (id, a) => client.answerPostMetric(id, a),
    read: (r) => reader.read(r), now: () => clock.t, log: (s) => logs.push(s),
  });
  return { loop, logs };
}

let nextRead = 1;
function read(venue: string, post_ref: string, extra: Partial<PostMetricRead> = {}): PostMetricRead {
  const sent = new Date(T0 - 25 * 3600_000).toISOString();
  return { read_id: nextRead++, draft_id: 7, venue, post_ref, offset: "24h", sent_at: sent, due_at: new Date(T0 - 3600_000).toISOString(),
    attempts: 0, lease_until: new Date(T0 + 15 * 60_000).toISOString(), ...extra };
}

/** Queue reads, run one loop pass, return what muster recorded per read id. */
async function run(reads: PostMetricRead[], o: { insights?: boolean } = {}) {
  m.metricReads.push(...reads);
  const w = world(o);
  await w.loop.runOnce();
  assert.deepEqual(m.metricRejects, [], "muster refused no answer");
  const by = new Map(m.metricAnswers.map((a) => [a.id, a.body]));
  return { by, logs: w.logs };
}

/** An Instagram post on the account, its permalink in Graph's shape. */
function igPost(code: string, path: "p" | "reel" = "p"): string {
  const p = g.addPost("instagram", `caption ${code}`, T0 - 25 * 3600_000);
  p.permalink = `https://www.instagram.com/${path}/${code}/`;
  return p.id;
}

const insightsCalls = () => g.requests.filter((r) => /\/(insights|video_insights)$/u.test(r.path));
const listingCalls = () => g.requests.filter((r) => r.method === "GET" && /\/media$/u.test(r.path));

// ---- positive controls: known non-zero counters arrive exactly ----

test("instagram: a permalink resolves through the listing and its insights arrive exactly (graph_insights)", async () => {
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { insights: { reach: 240, views: 410, likes: 12, comments: 3, saved: 2, shares: 1, total_interactions: 18 } });
  const r = read("instagram", "https://www.instagram.com/p/ABCdef123/");
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id), {
    status: "measured", observed_at: new Date(T0).toISOString(), source: "graph_insights",
    counters: { reach: 240, views: 410, likes: 12, comments: 3, saves: 2, shares: 1, interactions: 18 },
  });
  const call = insightsCalls()[0];
  assert.equal(call?.auth, `Bearer ${INSIGHTS_TOKEN}`, "insights go with the insights token");
  const metric = new URLSearchParams(call?.query ?? "").get("metric") ?? "";
  assert.ok(!/impressions|plays/u.test(metric), `no deprecated metric asked for: ${metric}`);
});

test("instagram: the permalink->id map is cached in the state dir; a Reel permalink and a second reader list nothing again", async () => {
  const a = igPost("ABCdef123");
  const b = igPost("XYZreel45", "reel");
  g.metricObjects.set(a, { insights: { likes: 5 } });
  g.metricObjects.set(b, { insights: { likes: 6, views: 70 } });
  const ra = read("instagram", "https://instagram.com/p/ABCdef123"); // no www, no trailing slash
  const rb = read("instagram", "https://www.instagram.com/reel/XYZreel45/");
  const { by } = await run([ra, rb]);
  assert.deepEqual(by.get(ra.read_id)?.["counters"], { likes: 5 });
  assert.deepEqual(by.get(rb.read_id)?.["counters"], { likes: 6, views: 70 });
  assert.equal(listingCalls().length, 1, "one listing served both reads");
  assert.ok(existsSync(join(dir.dir, "state", "post-metrics-ids.json")));
  const rc = read("instagram", "https://www.instagram.com/p/ABCdef123/");
  const again = await run([rc]);
  assert.deepEqual(again.by.get(rc.read_id)?.["counters"], { likes: 5 });
  assert.equal(listingCalls().length, 1, "a fresh reader read the cache, not the listing");
});

test("facebook post: lifetime reach 167 arrives, and the insights request carries period=lifetime", async () => {
  const id = `${PAGE}_2000001`;
  g.metricObjects.set(id, {
    fields: { comments: { data: [], summary: { total_count: 4 } }, shares: { count: 2 } },
    insights: { post_media_view: 530, post_total_media_view_unique: 167, post_reactions_like_total: 9 },
    dayToo: ["post_media_view", "post_total_media_view_unique"],
  });
  const r = read("facebook", `https://www.facebook.com/${PAGE}/posts/2000001`);
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id), {
    status: "measured", observed_at: new Date(T0).toISOString(), source: "graph_insights",
    counters: { comments: 4, shares: 2, views: 530, reach: 167, likes: 9 },
  });
  const q = new URLSearchParams(insightsCalls()[0]?.query ?? "");
  assert.equal(q.get("period"), "lifetime", "period=lifetime is sent");
});

test("facebook post: a lifetime entry (167) and a day entry (0) for the same metric yield 167", async () => {
  const id = `${PAGE}_2000002`;
  g.metricObjects.set(id, {
    fields: { comments: { summary: { total_count: 1 } }, shares: { count: 3 } },
    insights: { post_total_media_view_unique: 167, post_media_view: 300 },
    dayToo: ["post_total_media_view_unique", "post_media_view"], alwaysBoth: true,
  });
  const r = read("facebook", `${PAGE}_2000002`);
  const { by } = await run([r]);
  const c = by.get(r.read_id)?.["counters"] as Record<string, number>;
  assert.equal(c["reach"], 167);
  assert.equal(c["views"], 300);
});

test("insightValues: the lifetime entry wins whichever order Meta lists the periods in", () => {
  const map = { post_total_media_view_unique: "reach" } as const;
  const life = { name: "post_total_media_view_unique", period: "lifetime", values: [{ value: 167 }] };
  const day = { name: "post_total_media_view_unique", period: "day", values: [{ value: 0 }, { value: 0 }] };
  assert.deepEqual(insightValues({ data: [life, day] }, map), { reach: 167 });
  assert.deepEqual(insightValues({ data: [day, life] }, map), { reach: 167 });
});

test("facebook reel: its video's Reels insights arrive (reach 167, plays 845)", async () => {
  g.metricObjects.set("3000001", { reel: true, insights: { post_impressions_unique: 167, fb_reels_total_plays: 845 } });
  const r = read("facebook", "https://www.facebook.com/reel/3000001");
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id)?.["counters"], { reach: 167, views: 845 });
  assert.equal(by.get(r.read_id)?.["source"], "graph_insights");
  assert.equal(new URLSearchParams(insightsCalls()[0]?.query ?? "").get("period"), "lifetime");
});

test("facebook: a permalink with a non-numeric post id is found in the Page's posts", async () => {
  const p = g.addPost("facebook", "text", T0 - 25 * 3600_000);
  p.permalink = `https://www.facebook.com/${PAGE}/posts/pfbid0ABCdef123`;
  g.metricObjects.set(p.id, { fields: { comments: { summary: { total_count: 2 } }, shares: { count: 1 } }, insights: { post_total_media_view_unique: 50 } });
  const r = read("facebook", `https://facebook.com/${PAGE}/posts/pfbid0ABCdef123/?ref=x`);
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id)?.["counters"], { comments: 2, shares: 1, reach: 50 });
});

// ---- negative controls: never zeros for what was not read ----

test("unknown posts are unavailable with NO counters, never zeros", async () => {
  igPost("ABCdef123");
  const notListed = read("instagram", "https://www.instagram.com/p/NOTlisted9/");
  const igUnknownId = read("instagram", "17999999999999999");
  const fbUnknown = read("facebook", `https://www.facebook.com/${PAGE}/posts/9999999`);
  const reelUnknown = read("facebook", "https://www.facebook.com/reel/9999998");
  const junk = read("instagram", "https://example.com/not-a-post");
  const { by } = await run([notListed, igUnknownId, fbUnknown, reelUnknown, junk]);
  for (const r of [notListed, igUnknownId, fbUnknown, reelUnknown, junk]) {
    const a = by.get(r.read_id);
    assert.equal(a?.["status"], "unavailable", `${r.post_ref}: ${JSON.stringify(a)}`);
    assert.equal(a?.["counters"], undefined, `${r.post_ref} carries no counters`);
    assert.ok(String(a?.["detail"] ?? "").length > 0, "the reason is in detail");
  }
  assert.match(String(by.get(notListed.read_id)?.["detail"]), /not among account/u);
});

test("a metric missing from Meta's answer is omitted; a metric Meta returned as 0 is sent as 0", async () => {
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { insights: { likes: 0, comments: 7, reach: 31 } }); // no views, saved, shares, total_interactions
  const r = read("instagram", "https://www.instagram.com/p/ABCdef123/");
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id)?.["counters"], { likes: 0, comments: 7, reach: 31 });
});

test("Meta answering none of the metrics is unavailable, never an empty measured", async () => {
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { insights: {} });
  const r = read("instagram", "https://www.instagram.com/p/ABCdef123/");
  const { by } = await run([r]);
  assert.equal(by.get(r.read_id)?.["status"], "unavailable");
  assert.equal(by.get(r.read_id)?.["counters"], undefined);
  assert.match(String(by.get(r.read_id)?.["detail"]), /none of the metrics/u);
});

test("facebook shares: absent beside a comments summary is 0 shares; absent with no summary stays unreported", async () => {
  g.metricObjects.set(`${PAGE}_2000003`, { fields: { comments: { summary: { total_count: 6 } } }, insights: { post_reactions_like_total: 2 } });
  g.metricObjects.set(`${PAGE}_2000004`, { fields: {}, insights: { post_reactions_like_total: 3 } });
  const a = read("facebook", `${PAGE}_2000003`);
  const b = read("facebook", `${PAGE}_2000004`);
  const { by } = await run([a, b]);
  assert.deepEqual(by.get(a.read_id)?.["counters"], { comments: 6, shares: 0, likes: 2 });
  assert.deepEqual(by.get(b.read_id)?.["counters"], { likes: 3 });
});

test("transient Graph errors are not answered: the lease lapses and muster hands the read out again", async () => {
  const a = igPost("ABCdef123");
  g.metricObjects.set(a, { insights: { likes: 1 }, insightsError: { status: 500, code: 2, message: "Service temporarily unavailable" } });
  g.metricObjects.set(`${PAGE}_2000005`, { fields: { comments: { summary: { total_count: 1 } } }, insights: { post_media_view: 1 }, insightsError: { status: 400, code: 4, message: "Application request limit reached" } });
  g.metricObjects.set(`${PAGE}_2000006`, { fieldsError: { status: 400, code: 32, message: "Page request limit reached" } });
  g.metricObjects.set("3000002", { reel: true, insightsError: { status: 400, code: 613, message: "Calls to this api have exceeded the rate limit" } });
  const reads = [read("instagram", "https://www.instagram.com/p/ABCdef123/"), read("facebook", `${PAGE}_2000005`), read("facebook", `${PAGE}_2000006`), read("facebook", "https://www.facebook.com/reel/3000002")];
  const { by, logs } = await run(reads);
  assert.equal(by.size, 0, `nothing answered: ${JSON.stringify([...by])}`);
  assert.equal(logs.filter((l) => /not answered/u.test(l)).length, 4);
});

test("story venues and other venues are unavailable, and nothing is asked of Meta", async () => {
  const reads = [read("instagram_story", "17900000000000001", { offset: "story_final" }), read("facebook_story", "100000000000001_5"), read("whatsapp_status", "abc")];
  const { by } = await run(reads);
  for (const r of reads) {
    assert.equal(by.get(r.read_id)?.["status"], "unavailable");
    assert.equal(by.get(r.read_id)?.["counters"], undefined);
  }
  assert.equal(g.requests.length, 0);
});

// ---- the fallback without an insights token ----

test("without an insights token: graph_fields, the poster's token, likes and comments only; a Reel is unavailable", async () => {
  delete process.env[ENV]; // configured, but empty: same as not configured
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { fields: { like_count: 14, comments_count: 5 }, insights: { reach: 999, likes: 14 } });
  g.metricObjects.set(`${PAGE}_2000007`, { fields: { comments: { summary: { total_count: 8 } }, shares: { count: 3 } }, insights: { post_total_media_view_unique: 999 } });
  g.metricObjects.set("3000003", { reel: true, insights: { post_impressions_unique: 999 } });
  const ig = read("instagram", "https://www.instagram.com/p/ABCdef123/");
  const fb = read("facebook", `${PAGE}_2000007`);
  const reel = read("facebook", "https://www.facebook.com/reel/3000003");
  const { by } = await run([ig, fb, reel]);
  assert.deepEqual(by.get(ig.read_id), { status: "measured", observed_at: new Date(T0).toISOString(), source: "graph_fields", counters: { likes: 14, comments: 5 } });
  assert.deepEqual(by.get(fb.read_id)?.["counters"], { comments: 8, shares: 3 });
  assert.equal(by.get(fb.read_id)?.["source"], "graph_fields");
  assert.equal(by.get(reel.read_id)?.["status"], "unavailable");
  assert.match(String(by.get(reel.read_id)?.["detail"]), /insights_token/u);
  assert.equal(insightsCalls().length, 0, "no insights call without the insights token");
  assert.ok(g.requests.every((r) => r.auth === `Bearer ${TOKEN}`));
});

test("instagram: insights refused (permission, or Meta's unknown error for an unsupported metric) falls back to fields", async () => {
  const a = igPost("ABCdef123");
  const b = igPost("ABCdef124");
  g.metricObjects.set(a, { fields: { like_count: 4, comments_count: 1 }, insightsError: { status: 403, code: 10, message: "(#10) Application does not have permission" } });
  g.metricObjects.set(b, { fields: { like_count: 2, comments_count: 0 }, insightsError: { status: 500, code: 1, message: "An unknown error has occurred." } });
  const ra = read("instagram", "https://www.instagram.com/p/ABCdef123/");
  const rb = read("instagram", "https://www.instagram.com/p/ABCdef124/");
  const { by } = await run([ra, rb]);
  assert.deepEqual(by.get(ra.read_id)?.["counters"], { likes: 4, comments: 1 });
  assert.equal(by.get(ra.read_id)?.["source"], "graph_fields");
  assert.match(String(by.get(ra.read_id)?.["detail"]), /insights not read/u);
  assert.deepEqual(by.get(rb.read_id)?.["counters"], { likes: 2, comments: 0 });
});

// ---- the loop never takes posting down ----

test("a muster without post_metrics (403) or without the route (404) is logged once and asked again 30 min later", async () => {
  m.capabilities = ["messages", "draft_checks"];
  const w = world();
  await w.loop.runOnce();
  clock.t += 10 * 60_000;
  await w.loop.runOnce();
  assert.equal(m.requests.filter((r) => r.path === "/plugin/v1/post-metrics/claim").length, 1, "backed off");
  clock.t += METRICS_OFF_BACKOFF_MS;
  m.metricsRoute = false;
  await w.loop.runOnce();
  assert.equal(m.requests.filter((r) => r.path === "/plugin/v1/post-metrics/claim").length, 2);
  assert.equal(w.logs.filter((l) => /post metrics: muster answered/u.test(l)).length, 1, "logged once");
});

test("the claim asks for a bounded batch and a later pass waits for the interval", async () => {
  const w = world();
  await w.loop.runOnce();
  await w.loop.runOnce();
  assert.deepEqual(m.metricClaimCalls, [{ limit: 10 }]);
  clock.t += 5 * 60_000;
  await w.loop.runOnce();
  assert.equal(m.metricClaimCalls.length, 2);
});

// ---- refs ----

test("post_ref shapes: Instagram permalinks and Facebook post / Reel URLs", () => {
  assert.equal(igShortcode("https://www.instagram.com/p/ABCdef123/"), "ABCdef123");
  assert.equal(igShortcode("https://instagram.com/reel/ABCdef123"), "ABCdef123");
  assert.equal(igShortcode("https://www.instagram.com/p/ABCdef123/?igsh=x"), "ABCdef123");
  assert.equal(igShortcode("https://www.instagram.com/example/"), null);
  assert.equal(igShortcode("https://example.com/p/ABCdef123/"), null);
  assert.deepEqual(facebookRef(`https://www.facebook.com/${PAGE}/posts/2000001`), { kind: "post", id: `${PAGE}_2000001` });
  assert.deepEqual(facebookRef("https://www.facebook.com/reel/3000001"), { kind: "video", id: "3000001" });
  assert.deepEqual(facebookRef(`${PAGE}_2000001`), { kind: "post", id: `${PAGE}_2000001` });
  assert.deepEqual(facebookRef("3000001"), { kind: "video", id: "3000001" });
  assert.deepEqual(facebookRef(`https://www.facebook.com/permalink.php?story_fbid=2000001&id=${PAGE}`), { kind: "post", id: `${PAGE}_2000001` });
  assert.equal(facebookRef(`https://www.facebook.com/${PAGE}/posts/pfbid0ABC`)?.kind, "permalink");
  assert.equal(facebookRef("https://example.com/reel/1"), null);
});
