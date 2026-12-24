// Post-metric reads end to end: a fake muster leases reads, the real loop
// claims them, the real Meta reader reads a fake Graph API, and the answers
// land back in the fake muster, which validates them as muster does (closed
// counter keys, measured needs a counter, unavailable carries none). No network.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { MusterClient, type PostMetricRead } from "../src/muster/client.ts";
import { PostMetricsLoop, METRICS_OFF_BACKOFF_MS } from "../src/postMetrics.ts";
import { MetaMetricsReader, facebookRef, insightValues } from "../src/sites/metaMetrics.ts";
import type { MetaConfig } from "../src/config.ts";
import { FakeMuster, TOKEN as MUSTER_TOKEN } from "./helpers/fakeMuster.ts";
import { FakeGraph, PAGE, TOKEN, INSIGHTS_TOKEN, VERSION } from "./helpers/fakeGraph.ts";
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
    cfg: cfg(o), now: () => clock.t, sleep: async () => undefined, log: (s) => logs.push(s),
    timing: { requestTimeoutMs: 5_000, pollStepMs: 1, pollTimeoutMs: 1, rebuilds: 0, readbackTries: 1, readbackStepMs: 1, sinceSlackMs: 0, maxPages: 5 },
  });
  const client = new MusterClient({ baseUrl: m.url, token: MUSTER_TOKEN, sleep: async () => undefined, attempts: 2 });
  const loop = new PostMetricsLoop({
    claim: (n) => client.claimPostMetrics(n), answer: (id, a) => client.answerPostMetric(id, a),
    read: (r) => reader.read(r), now: () => clock.t, log: (s) => logs.push(s),
  });
  return { loop, logs, reader };
}

let nextRead = 1;
/** A read of the post muster knows by post_id (its post_ref is the URL a
 * person sees: never read by). */
function read(venue: string, post_id: string, extra: Partial<PostMetricRead> = {}): PostMetricRead {
  const sent = new Date(T0 - 25 * 3600_000).toISOString();
  return { read_id: nextRead++, draft_id: 7, venue, post_id, post_ref: "https://social.example/p/NOTread/", offset: "24h", sent_at: sent, due_at: new Date(T0 - 3600_000).toISOString(),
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

/** An Instagram post on the account, its permalink in Graph's shape: its media id. */
function igPost(code: string, path: "p" | "reel" = "p"): string {
  const p = g.addPost("instagram", `caption ${code}`, T0 - 25 * 3600_000);
  p.permalink = `https://www.instagram.com/${path}/${code}/`;
  return p.id;
}

const insightsCalls = () => g.requests.filter((r) => /\/(insights|video_insights)$/u.test(r.path));
const listingCalls = () => g.requests.filter((r) => r.method === "GET" && /\/(media|posts|videos)$/u.test(r.path));

// ---- positive controls: known non-zero counters arrive exactly ----

test("instagram: read by its media id, its insights arrive exactly (graph_insights), and nothing is listed", async () => {
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { insights: { reach: 240, views: 410, likes: 12, comments: 3, saved: 2, shares: 1, total_interactions: 18 } });
  const r = read("instagram", id);
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id), {
    status: "measured", observed_at: new Date(T0).toISOString(), source: "graph_insights",
    counters: { reach: 240, views: 410, likes: 12, comments: 3, saves: 2, shares: 1, interactions: 18 },
  });
  const call = insightsCalls()[0];
  assert.equal(call?.auth, `Bearer ${INSIGHTS_TOKEN}`, "insights go with the insights token");
  const metric = new URLSearchParams(call?.query ?? "").get("metric") ?? "";
  assert.ok(!/impressions|plays/u.test(metric), `no deprecated metric asked for: ${metric}`);
  assert.equal(listingCalls().length, 0, "a read never walks a listing");
});

test("facebook post: lifetime reach 167 arrives, and the insights request carries period=lifetime", async () => {
  const id = `${PAGE}_2000001`;
  g.metricObjects.set(id, {
    fields: { comments: { data: [], summary: { total_count: 4 } }, shares: { count: 2 } },
    insights: { post_media_view: 530, post_total_media_view_unique: 167, post_reactions_like_total: 9 },
    dayToo: ["post_media_view", "post_total_media_view_unique"],
  });
  const r = read("facebook", `${PAGE}_2000001`);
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

test("facebook reel: its video's Reels insights arrive (plays 45 as views; Meta offers a Reel no reach)", async () => {
  // the values Meta answered live for one Reel (2026-12-24)
  g.metricObjects.set("3000001", { reel: true, insights: { fb_reels_total_plays: 45, blue_reels_play_count: 43, fb_reels_replay_count: 2 } });
  const r = read("facebook", "3000001");
  const { by } = await run([r]);
  assert.equal(by.get(r.read_id)?.["status"], "measured", `reel read: ${JSON.stringify(by.get(r.read_id))}`);
  assert.deepEqual(by.get(r.read_id)?.["counters"], { views: 45 });
  assert.equal(by.get(r.read_id)?.["source"], "graph_insights");
  const q = new URLSearchParams(insightsCalls()[0]?.query ?? "");
  assert.equal(q.get("metric"), "fb_reels_total_plays");
  assert.equal(q.get("period"), "lifetime");
});

test("fake Graph, like Meta: one metric a Reel does not offer fails the whole video_insights request", async () => {
  g.metricObjects.set("3000004", { reel: true, insights: { fb_reels_total_plays: 45 } });
  const ask = async (metric: string) => {
    const res = await fetch(`${g.url}/${VERSION}/3000004/video_insights?${new URLSearchParams({ metric, period: "lifetime" })}`, { headers: { authorization: `Bearer ${INSIGHTS_TOKEN}` } });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const bad = await ask("post_impressions_unique,fb_reels_total_plays");
  assert.equal(bad.status, 400);
  assert.deepEqual((bad.body["error"] as Record<string, unknown>)["message"], "(#100) The value must be a valid insights metric");
  const good = await ask("fb_reels_total_plays");
  assert.equal(good.status, 200);
  assert.equal((good.body["data"] as unknown[]).length, 1);
});

// ---- negative controls: never zeros for what was not read ----

test("unknown posts are unavailable with NO counters, never zeros", async () => {
  igPost("ABCdef123");
  const igUnknownId = read("instagram", "17999999999999999");
  const fbUnknown = read("facebook", `${PAGE}_9999999`);
  const reelUnknown = read("facebook", "9999998");
  const igJunk = read("instagram", "https://social.example/p/ABCdef123/");
  const fbJunk = read("facebook", "pfbid0ABCdef123");
  const all = [igUnknownId, fbUnknown, reelUnknown, igJunk, fbJunk];
  const { by } = await run(all);
  for (const r of all) {
    const a = by.get(r.read_id);
    assert.equal(a?.["status"], "unavailable", `${r.post_id}: ${JSON.stringify(a)}`);
    assert.equal(a?.["counters"], undefined, `${r.post_id} carries no counters`);
    assert.ok(String(a?.["detail"] ?? "").length > 0, "the reason is in detail");
  }
  assert.match(String(by.get(igJunk.read_id)?.["detail"]), /is not a media id/u);
  assert.equal(listingCalls().length, 0, "an unknown id is never looked up in a listing");
});

test("a metric missing from Meta's answer is omitted; a metric Meta returned as 0 is sent as 0", async () => {
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { insights: { likes: 0, comments: 7, reach: 31 } }); // no views, saved, shares, total_interactions
  const r = read("instagram", id);
  const { by } = await run([r]);
  assert.deepEqual(by.get(r.read_id)?.["counters"], { likes: 0, comments: 7, reach: 31 });
});

test("Meta answering none of the metrics is unavailable, never an empty measured", async () => {
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { insights: {} });
  const r = read("instagram", id);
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
  const reads = [read("instagram", a), read("facebook", `${PAGE}_2000005`), read("facebook", `${PAGE}_2000006`), read("facebook", "3000002")];
  const { by, logs } = await run(reads);
  assert.equal(by.size, 0, `nothing answered: ${JSON.stringify([...by])}`);
  assert.equal(logs.filter((l) => /not answered/u.test(l)).length, 4);
});

test("a venue this plugin does not read is unavailable, and nothing is asked of Meta", async () => {
  const reads = [read("whatsapp_status", "abc"), read("example", "17900000000000001")];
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
  g.metricObjects.set("3000003", { reel: true, insights: { fb_reels_total_plays: 999 } });
  const ig = read("instagram", id);
  const fb = read("facebook", `${PAGE}_2000007`);
  const reel = read("facebook", "3000003");
  const { by } = await run([ig, fb, reel]);
  assert.deepEqual(by.get(ig.read_id), { status: "measured", observed_at: new Date(T0).toISOString(), source: "graph_fields", counters: { likes: 14, comments: 5 } });
  assert.deepEqual(by.get(fb.read_id)?.["counters"], { comments: 8, shares: 3 });
  assert.equal(by.get(fb.read_id)?.["source"], "graph_fields");
  assert.equal(by.get(reel.read_id)?.["status"], "unavailable");
  assert.match(String(by.get(reel.read_id)?.["detail"]), /insights_token/u);
  assert.equal(insightsCalls().length, 0, "no insights call without the insights token");
  assert.ok(g.requests.every((r) => r.auth === `Bearer ${TOKEN}`));
});

test("instagram: insights refused (a permission) fall back to fields; Meta's unknown error (code 1) is NOT answered", async () => {
  const a = igPost("ABCdef123");
  const b = igPost("ABCdef124");
  const c = igPost("ABCdef125");
  g.metricObjects.set(a, { fields: { like_count: 4, comments_count: 1 }, insightsError: { status: 403, code: 10, message: "(#10) Application does not have permission" } });
  g.metricObjects.set(b, { fields: { like_count: 2, comments_count: 0 }, insightsError: { status: 500, code: 1, message: "An unknown error has occurred." } });
  g.metricObjects.set(c, { fields: { like_count: 3, comments_count: 0 }, insightsError: { status: 400, code: 1, message: "An unknown error has occurred." } });
  const ra = read("instagram", a);
  const rb = read("instagram", b);
  const rc = read("instagram", c);
  const { by, logs } = await run([ra, rb, rc]);
  assert.deepEqual(by.get(ra.read_id)?.["counters"], { likes: 4, comments: 1 });
  assert.equal(by.get(ra.read_id)?.["source"], "graph_fields");
  assert.match(String(by.get(ra.read_id)?.["detail"]), /insights not read/u);
  for (const r of [rb, rc]) {
    assert.equal(by.has(r.read_id), false, `code 1 (${r.post_id}) is left for the lease to lapse, never answered fields-only`);
  }
  assert.equal(logs.filter((l) => /not answered/u.test(l)).length, 2);
});

test("a configured insights token that cannot be read is said ONCE, loudly, with its source and never a value; startup state says so", async () => {
  delete process.env[ENV]; // configured (meta.insights_token.env) but unset
  const id = igPost("ABCdef123");
  g.metricObjects.set(id, { fields: { like_count: 1, comments_count: 0 } });
  m.metricReads.push(read("instagram", id), read("instagram", id));
  const w = world();
  const st = w.reader.tokenState();
  assert.deepEqual([st.mode, st.broken], ["fields", true]);
  assert.match(st.detail, new RegExp(`configured \\(\\$${ENV}\\) but cannot be read`, "u"));
  await w.loop.runOnce();
  const warn = w.logs.filter((l) => /WARNING meta\.insights_token is configured/u.test(l));
  assert.equal(warn.length, 1, `warned once over two reads: ${JSON.stringify(w.logs)}`);
  assert.ok(!w.logs.join("\n").includes(INSIGHTS_TOKEN), "no token value in any log");
  // CONTROL: set, it is insights; not configured, it is plain fields (not broken).
  process.env[ENV] = INSIGHTS_TOKEN;
  assert.deepEqual([world().reader.tokenState().mode, world().reader.tokenState().broken], ["insights", false]);
  assert.match(world().reader.tokenState().detail, new RegExp(`from \\$${ENV}`, "u"));
  const plain = world({ insights: false }).reader.tokenState();
  assert.deepEqual([plain.mode, plain.broken], ["fields", false]);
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

test("a slow Graph cannot hold posting: a pass stops starting reads past its budget, and between reads once stopping", async () => {
  // Each read takes 15 s of the fake clock (a hung Graph answering at its timeout).
  const reads = Array.from({ length: 10 }, (_, i) => read("instagram", String(17900000000000100 + i)));
  m.metricReads.push(...reads);
  const client = new MusterClient({ baseUrl: m.url, token: MUSTER_TOKEN, sleep: async () => undefined, attempts: 2 });
  const logs: string[] = [];
  let readsMade = 0;
  let stopping = false;
  const loop = new PostMetricsLoop({
    claim: (n) => client.claimPostMetrics(n), answer: (id, a) => client.answerPostMetric(id, a),
    read: async () => { readsMade++; clock.t += 15_000; return { action: "answer", status: "unavailable", detail: "slow" }; },
    now: () => clock.t, log: (s) => logs.push(s), passBudgetMs: 20_000, intervalMs: 60_000, shouldYield: () => stopping,
  });
  const start = clock.t;
  await loop.runOnce();
  assert.equal(readsMade, 2, "15 s + 15 s spends the 20 s budget: no third read starts");
  assert.ok(logs.some((l) => /over its 20s budget; 8 read\(s\) left/u.test(l)), JSON.stringify(logs));
  // The next pass is due an interval after this one ENDED (start + 30 s), not after it began.
  clock.t = start + 30_000 + 60_000 - 1;
  await loop.runOnce();
  assert.equal(readsMade, 2, "not due yet: the interval counts from the pass's end");
  clock.t += 1;
  stopping = true;
  m.metricReads.push(...reads.slice(0, 3).map((r) => ({ ...r, read_id: r.read_id + 1000 })));
  await loop.runOnce();
  assert.equal(readsMade, 3, "stopping: the pass ends after the read in hand");
  assert.ok(logs.some((l) => /pass stopped/u.test(l)));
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

// ---- ids ----

test("facebook post_id shapes: a post id is <page>_<post>, a Reel's is its video id; nothing else is read", () => {
  assert.deepEqual(facebookRef(`${PAGE}_2000001`), { kind: "post", id: `${PAGE}_2000001` });
  assert.deepEqual(facebookRef("3000001"), { kind: "video", id: "3000001" });
  assert.equal(facebookRef(`https://www.facebook.com/${PAGE}/posts/2000001`), null);
  assert.equal(facebookRef("pfbid0ABC"), null);
});
