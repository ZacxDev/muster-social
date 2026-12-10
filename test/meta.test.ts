// The Graph API adapter (instagram, facebook) end to end: a fake muster, the
// real journal on disk, real media files, the real poster and checker, against
// a fake Graph API and media host (test/helpers/fakeGraph.ts). No network.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { Journal, phaseOf } from "../src/journal.ts";
import { MusterClient, type Claim } from "../src/muster/client.ts";
import { Poster } from "../src/poster.ts";
import { Checker } from "../src/checker.ts";
import { sha256Hex } from "../src/media.ts";
import { makeMetaAdapter, MAX_CAROUSEL, MAX_REEL_BYTES, type MetaTiming } from "../src/sites/meta.ts";
import { checkDraft } from "../src/rules.ts";
import { parseConfig, type MetaConfig } from "../src/config.ts";
import type { ApiAdapter, ApiPostContext, PostOutcome } from "../src/sites/types.ts";
import { FakeMuster, TOKEN as MUSTER_TOKEN } from "./helpers/fakeMuster.ts";
import { FakeGraph, IG, PAGE, TOKEN, APP_TOKEN, MEDIA_AUTH, VERSION, ALL_SCOPES } from "./helpers/fakeGraph.ts";
import { jpegSized, mp4Bytes, putMedia, site, tmp } from "./helpers/env.ts";

const T0 = Date.UTC(2026, 0, 2, 17, 30); // 17:30 UTC
const FAST_META: MetaTiming = Object.freeze({
  requestTimeoutMs: 5_000, pollStepMs: 1_000, pollTimeoutMs: 10_000, rebuilds: 2,
  readbackTries: 2, readbackStepMs: 1_000, sinceSlackMs: 120_000, maxPages: 5,
});

let m: FakeMuster;
let g: FakeGraph;
let dir: { dir: string; done: () => void };
const clock = { t: T0 };

beforeEach(async () => {
  clock.t = T0;
  m = new FakeMuster();
  await m.start();
  g = new FakeGraph(() => clock.t);
  await g.start();
  dir = tmp("meta-");
  mkdirSync(join(dir.dir, "secrets"), { recursive: true });
  writeFileSync(join(dir.dir, "secrets", "token"), TOKEN + "\n", { mode: 0o600 });
  writeFileSync(join(dir.dir, "secrets", "media"), MEDIA_AUTH + "\n", { mode: 0o600 });
  writeFileSync(join(dir.dir, "secrets", "app"), APP_TOKEN + "\n", { mode: 0o600 });
});
afterEach(async () => {
  await m.stop();
  await g.stop();
  dir.done();
});

function metaCfg(o: { appToken?: boolean; aiLabel?: boolean } = {}): MetaConfig {
  return {
    graph_version: VERSION,
    graph_url: g.url,
    rupload_url: g.url,
    ...(o.aiLabel ? { label_ai_generated: true } : {}),
    token: { file: join(dir.dir, "secrets", "token") },
    ...(o.appToken ? { app_token: { file: join(dir.dir, "secrets", "app") } } : {}),
    media_host: {
      put_url: `${g.url}/admin/social/{sha256}.{ext}`,
      public_url: `${g.url}/social/{sha256}.{ext}`,
      auth_header: "X-Media-Auth",
      auth: { file: join(dir.dir, "secrets", "media") },
    },
  };
}

interface World {
  poster: Poster;
  checker: Checker;
  journal: Journal;
  adapters: { instagram: ApiAdapter; facebook: ApiAdapter };
  logs: string[];
}

const journalPath = () => join(dir.dir, "state", "journal.jsonl");

function world(o: { journal?: Journal; timing?: Partial<MetaTiming>; noRenew?: boolean; instagram?: ApiAdapter; appToken?: boolean; aiLabel?: boolean } = {}): World {
  const timing = { ...FAST_META, ...o.timing };
  const deps = { cfg: metaCfg({ appToken: !!o.appToken, aiLabel: !!o.aiLabel }), now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; }, timing };
  const adapters = {
    instagram: o.instagram ?? makeMetaAdapter("instagram", deps),
    facebook: makeMetaAdapter("facebook", deps),
  };
  const logs: string[] = [];
  const journal = o.journal ?? new Journal(journalPath());
  g.journalPath = journalPath();
  const client = new MusterClient({ baseUrl: m.url, token: MUSTER_TOKEN, sleep: async () => undefined, attempts: 3 });
  const sink = o.noRenew ? { result: client.result.bind(client) } : client;
  const sites = { instagram: site(IG), facebook: site(PAGE) };
  const noBrowser = async () => {
    throw new Error("an API venue never opens a browser");
  };
  const poster = new Poster({
    client: sink, journal, adapters, sites, mediaRoot: join(dir.dir, "media"), stateDir: join(dir.dir, "state"),
    openDriver: noBrowser, now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, log: (s) => logs.push(s),
  });
  const checker = new Checker({
    client, adapters, sites, mediaRoot: join(dir.dir, "media"), checkSession: true, openDriver: noBrowser, now: () => clock.t, log: (s) => logs.push(s),
  });
  return { poster, checker, journal, adapters, logs };
}

/** `n` cover images (1080x1350, 4:5) under media_root; returns the claim's media list. */
function covers(n: number, salt = 0) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const b = jpegSized(1080, 1350, salt * 16 + i);
    putMedia(join(dir.dir, "media"), `mod/c${salt}-${i}`, "jpg", b);
    out.push({ ref: `mod/c${salt}-${i}`, sha256: sha256Hex(b), content_type: "image/jpeg", size: b.length });
  }
  return out;
}

function claim(id: number, body: string, venue: "instagram" | "facebook", media: Claim["media"] = []): Claim {
  m.claimed.add(id);
  g.draftForText.set(body, id);
  return {
    draft_id: id, kind: "outbound", message_external_id: "", body, body_sha256: sha256Hex(body),
    approved_at: "2026-01-01T00:00:00Z", venue, target: { kind: "post", ref: "" }, media,
  };
}

const secretsSeen = (w: World) => {
  const hay = [
    ...w.logs,
    ...[...m.results.values()].map((r) => JSON.stringify(r)),
    ...m.verdictCalls.map((v) => v.detail),
    readFileSyncSafe(journalPath()),
  ].join("\n");
  return [TOKEN, MEDIA_AUTH.replace("Bearer ", "")].filter((s) => hay.includes(s));
};

function readFileSyncSafe(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------

test("instagram carousel: child containers, the carousel, FINISHED, then ONE media_publish after the journal's open record", async () => {
  const w = world();
  const out = await w.poster.handle(claim(1, "Five ideas for a calmer morning.\n\nexample.com/m", "instagram", covers(3)));
  assert.equal(out.action, "posted");
  assert.equal(g.publishCount("instagram"), 1);
  const post = g.posts[0];
  assert.equal(post?.text, "Five ideas for a calmer morning.\n\nexample.com/m");
  assert.equal(post?.media.length, 3, "three carousel children");
  assert.equal(post?.journalOpenAtPublish, true, "the open record was on disk before media_publish");
  const carousel = [...g.containers.values()].find((c) => c.mediaType === "CAROUSEL");
  assert.equal(carousel?.children.length, 3);
  assert.ok([...g.containers.values()].filter((c) => c.carouselItem).every((c) => c.imageUrl?.startsWith(`${g.url}/social/`)));
  assert.deepEqual(m.results.get(1), { ok: true, external_ref: post?.permalink, detail: `instagram post ${post?.id} read back` });
  assert.equal(phaseOf(w.journal.get(1) as never), "posted");
});

test("instagram single image: one container with the caption, no carousel", async () => {
  const w = world();
  const out = await w.poster.handle(claim(2, "One image", "instagram", covers(1)));
  assert.equal(out.action, "posted");
  assert.equal([...g.containers.values()].filter((c) => c.mediaType === "CAROUSEL").length, 0);
  assert.equal(g.posts[0]?.media.length, 1);
});

test("facebook: unpublished /photos, then /feed with attached_media, after the journal's open record", async () => {
  const w = world();
  const out = await w.poster.handle(claim(3, "Hello from the Page", "facebook", covers(2)));
  assert.equal(out.action, "posted");
  assert.equal(g.publishCount("facebook"), 1);
  assert.equal(g.photos.size, 2);
  assert.ok([...g.photos.values()].every((p) => p.published === false), "photos are unpublished");
  assert.deepEqual(g.posts[0]?.media, [...g.photos.keys()]);
  assert.equal(g.posts[0]?.journalOpenAtPublish, true);
  assert.equal(m.results.get(3)?.ok, true);
});

test("crash after publish: the next run adopts the post by its exact caption and reports it once", async () => {
  // media_publish goes through, its answer is lost, and the listing lags, so
  // the in-flight read-back cannot see it: unknown, not reported.
  g.publishDropAnswer = 1;
  g.hideNewerFromListings = 100;
  g.hideUntilMs = T0;
  const w1 = world();
  const out = await w1.poster.handle(claim(4, "Adopt me", "instagram", covers(2)));
  assert.equal(out.action, "unknown");
  assert.equal(g.publishCount(), 1);
  assert.equal(m.results.has(4), false, "an unknown outcome is never reported as failed");
  assert.equal(w1.poster.readyToClaim().ready, false);

  // restart: a fresh journal from disk and a fresh poster; the listing caught up
  g.hideNewerFromListings = 0;
  const w2 = world({ journal: new Journal(journalPath()) });
  await w2.poster.reconcile();
  const s = w2.journal.get(4);
  assert.equal(phaseOf(s as never), "posted");
  assert.equal(s?.outcome?.adopted, true);
  assert.equal(m.results.get(4)?.ok, true);
  assert.equal(m.results.get(4)?.external_ref, g.posts[0]?.permalink);
  assert.equal(w2.poster.readyToClaim().ready, true, "claiming resumes");
  assert.equal(g.publishCount(), 1, "still one post");
});

test("a hard crash with only claimed+open on disk: the restart adopts the post made that day, even after midnight", async () => {
  const j = new Journal(journalPath());
  const body = "Crash before the outcome";
  j.append({ t: "claimed", draft_id: 5, venue: "facebook", target_kind: "post", target_ref: "", body_sha256: sha256Hex(body), at: T0 });
  j.append({ t: "open", draft_id: 5, venue: "facebook", at: T0 + 1000 });
  m.claimed.add(5);
  const p = g.addPost("facebook", body, T0 + 2000);
  clock.t = Date.UTC(2026, 0, 3, 0, 10); // the restart comes after midnight UTC
  const w = world({ journal: new Journal(journalPath()) });
  await w.poster.reconcile();
  assert.equal(m.results.get(5)?.ok, true);
  assert.equal(m.results.get(5)?.external_ref, p.permalink);
});

test("adoption is exact: a caption differing by whitespace, an older post, or two matches are never adopted", async () => {
  const body = "Exact caption";
  const seed = (id: number) => {
    const j = new Journal(journalPath());
    j.append({ t: "claimed", draft_id: id, venue: "instagram", target_kind: "post", target_ref: "", body_sha256: sha256Hex(body), at: T0 });
    j.append({ t: "open", draft_id: id, venue: "instagram", at: T0 });
    m.claimed.add(id);
  };
  seed(6);
  g.addPost("instagram", body + " ", T0 + 1000); // not the same text
  g.addPost("instagram", body, Date.UTC(2026, 0, 1, 23, 59)); // the day before
  let w = world({ journal: new Journal(journalPath()) });
  await w.poster.reconcile();
  assert.equal(phaseOf(w.journal.get(6) as never), "open");
  assert.equal(m.results.has(6), false);

  g.addPost("instagram", body, T0 + 2000);
  g.addPost("instagram", body, T0 + 3000); // two posts with this exact text today
  w = world({ journal: new Journal(journalPath()) });
  await w.poster.reconcile();
  assert.equal(phaseOf(w.journal.get(6) as never), "open", "two matches: unsure, stays unknown");
  assert.equal(m.results.has(6), false);
  assert.ok(w.logs.some((l) => /2 instagram posts .* have this exact text/u.test(l)));
});

test("no double post when retried: a lost publish answer is read back; the same draft again, or a retry, posts nothing more", async () => {
  g.publishDropAnswer = 1;
  const w = world();
  const media = covers(2);
  const first = await w.poster.handle(claim(7, "Only once", "instagram", media));
  assert.equal(first.action, "posted", "the read-back found it by its text");
  assert.equal(g.publishCount(), 1);
  // muster never offers a draft twice, but if it did:
  assert.equal((await w.poster.handle(claim(7, "Only once", "instagram", media))).action, "already-attempted");
  // a retry is a new draft with the same body: an identical post is up today
  const retry = await w.poster.handle(claim(8, "Only once", "instagram", media));
  assert.deepEqual([retry.action, retry.action === "refused" && retry.code], ["refused", "duplicate_present"]);
  assert.equal(g.publishCount(), 1, "still one post");
  assert.equal(w.journal.everOpened(8), false);
  assert.equal(m.results.get(8)?.ok, false);
});

test("a duplicate check that cannot read the whole day refuses (fails closed), nothing is built", async () => {
  g.pageSize = 1;
  for (let i = 0; i < 6; i++) g.addPost("instagram", `other ${i}`, T0 - 1000 * (i + 1));
  const w = world({ timing: { maxPages: 2 } });
  const out = await w.poster.handle(claim(9, "Fresh text", "instagram", covers(1)));
  assert.equal(out.action === "refused" && out.code, "page_not_loaded");
  assert.equal(g.containers.size, 0);
  assert.equal(g.publishCount(), 6);
});

test("scope refusal: the check and the claim both refuse, naming the missing scopes; nothing is uploaded or built", async () => {
  g.scopes = ALL_SCOPES.filter((s) => s !== "instagram_content_publish" && s !== "pages_manage_posts");
  const w = world();
  const media = covers(1);
  m.awaiting.push({ draft_id: 10, kind: "outbound", message_external_id: "", body: "x", created_at: "", venue: "instagram", target: { kind: "post", ref: "" }, media: media.map((x) => ({ ref: x.ref, uploaded: false })) });
  m.awaiting.push({ draft_id: 11, kind: "outbound", message_external_id: "", body: "y", created_at: "", venue: "facebook", target: { kind: "post", ref: "" }, media: [] });
  const vs = await w.checker.runOnce();
  assert.deepEqual(vs.map((v) => v.verdict), ["refused", "refused"]);
  assert.match(m.verdicts.get(10)?.detail ?? "", /instagram: the Graph API token lacks the scope instagram_content_publish$/u);
  assert.match(m.verdicts.get(11)?.detail ?? "", /facebook: the Graph API token lacks the scope pages_manage_posts$/u);

  const hostedBefore = g.hosted.size;
  const out = await w.poster.handle(claim(12, "x", "instagram", media));
  assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "token"]);
  assert.match(m.results.get(12)?.detail ?? "", /lacks the scope instagram_content_publish/u);
  assert.equal(g.hosted.size, hostedBefore);
  assert.equal(g.containers.size, 0);
});

test("no token yet, an invalid or an expired token: refused cleanly, and the check takes a new token at once", async () => {
  const w = world();
  rmSync(join(dir.dir, "secrets", "token"));
  m.awaiting.push({ draft_id: 13, kind: "outbound", message_external_id: "", body: "y", created_at: "", venue: "facebook", target: { kind: "post", ref: "" }, media: [] });
  const ev = await w.checker.evaluate(m.awaiting[0] as never);
  assert.deepEqual(ev, { draftId: 13, verdict: "refused", detail: `facebook: the token check failed: no Graph API token in ${join(dir.dir, "secrets", "token")}` });
  writeFileSync(join(dir.dir, "secrets", "token"), TOKEN, { mode: 0o600 });
  assert.equal((await w.checker.evaluate(m.awaiting[0] as never)).verdict, "sendable", "a refusal is not cached");

  g.tokenExpiresAt = Math.floor(T0 / 1000) - 1;
  const w2 = world();
  const out = await w2.poster.handle(claim(14, "z", "facebook"));
  assert.equal(out.action === "refused" && out.code, "token");
  assert.match(m.results.get(14)?.detail ?? "", /token expired/u);
  g.tokenExpiresAt = 0;
  g.tokenValid = false;
  const out2 = await world().poster.handle(claim(15, "z2", "facebook"));
  assert.match(out2.action === "refused" ? out2.detail : "", /the Graph API token is not valid: Session has expired/u);
});

test("the Graph API cannot be reached: the check defers (never refuses), the verdict waits", async () => {
  const w = world();
  await g.stop();
  const ev = await w.checker.evaluate({ draft_id: 16, kind: "outbound", message_external_id: "", body: "y", created_at: "", venue: "facebook", target: { kind: "post", ref: "" }, media: [] });
  assert.equal(ev.verdict, "deferred");
  await g.start(); // afterEach stops it
});

test("an EXPIRED carousel container or an ERROR child is rebuilt; a set that never finishes is refused before publishing", async () => {
  // build 1: children FINISHED, carousel EXPIRED; build 2 publishes
  g.containerScripts = [["FINISHED"], ["FINISHED"], ["EXPIRED"]];
  const w = world();
  const out = await w.poster.handle(claim(17, "Rebuilt once", "instagram", covers(2)));
  assert.equal(out.action, "posted");
  assert.equal([...g.containers.values()].filter((c) => c.mediaType === "CAROUSEL").length, 2, "the carousel was built twice");
  assert.ok(w.logs.some((l) => /rebuilding the containers \(container \d+ is EXPIRED/u.test(l)));

  // a child in ERROR: rebuilt
  g.containers.clear();
  g.containerScripts = [["ERROR"], ["FINISHED"]];
  const out2 = await world().poster.handle(claim(18, "Child error", "instagram", covers(2, 1)));
  assert.equal(out2.action, "posted");

  // ERROR on every build: refused, never published, nothing armed
  g.containers.clear();
  g.defaultScript = ["ERROR"];
  const w3 = world();
  const out3 = await w3.poster.handle(claim(19, "Never finishes", "instagram", covers(1, 2)));
  assert.deepEqual([out3.action, out3.action === "refused" && out3.code], ["refused", "container_error"]);
  assert.equal(g.containers.size, 3, "built 1 + 2 rebuilds");
  assert.equal(w3.journal.everOpened(19), false);
  assert.equal(g.publishCount(), 2);
});

test("FB and IG fail independently: one venue's refusal or error does not touch the other's post", async () => {
  // the token has every Instagram scope but not pages_manage_posts
  g.scopes = ALL_SCOPES.filter((s) => s !== "pages_manage_posts");
  const w = world();
  const fb = await w.poster.handle(claim(20, "Same day, FB", "facebook", covers(1)));
  const ig = await w.poster.handle(claim(21, "Same day, IG", "instagram", covers(1, 1)));
  assert.equal(fb.action === "refused" && fb.code, "token");
  assert.equal(ig.action, "posted");
  assert.equal(g.publishCount("instagram"), 1);

  // and the other way: Instagram containers keep failing, Facebook posts
  g.scopes = [...ALL_SCOPES];
  g.defaultScript = ["ERROR"];
  const ig2 = await w.poster.handle(claim(22, "IG broken", "instagram", covers(1, 2)));
  const fb2 = await w.poster.handle(claim(23, "FB fine", "facebook", covers(1, 3)));
  assert.equal(ig2.action === "refused" && ig2.code, "container_error");
  assert.equal(fb2.action, "posted");
  assert.deepEqual([m.results.get(22)?.ok, m.results.get(23)?.ok], [false, true]);
});

test("carousel: at most 10 children; 11 are refused by the check and the claim, 10 post", async () => {
  const w = world();
  const eleven = covers(MAX_CAROUSEL + 1);
  const ev = await w.checker.evaluate({ draft_id: 24, kind: "outbound", message_external_id: "", body: "many", created_at: "", venue: "instagram", target: { kind: "post", ref: "" }, media: eleven.map((x) => ({ ref: x.ref, uploaded: false })) });
  assert.equal(ev.verdict, "refused");
  assert.match(ev.verdict === "refused" ? ev.detail : "", /11 images; a instagram post takes at most 10/u);
  const out = await w.poster.handle(claim(25, "too many", "instagram", eleven));
  assert.equal(out.action === "refused" && out.code, "rules");
  assert.equal(g.containers.size, 0);

  const ten = await w.poster.handle(claim(26, "ten", "instagram", eleven.slice(0, MAX_CAROUSEL)));
  assert.equal(ten.action, "posted");
  assert.equal(g.posts[0]?.media.length, 10);
  assert.equal(10, MAX_CAROUSEL);
});

test("instagram media rules: JPEG only, aspect ratio 4:5 to 1.91:1, at least one image, at most 30 hashtags", async () => {
  const w = world();
  const wide = jpegSized(1000, 400);
  putMedia(join(dir.dir, "media"), "mod/wide", "jpg", wide);
  const out = await w.poster.handle(claim(27, "wide", "instagram", [{ ref: "mod/wide", sha256: sha256Hex(wide), content_type: "image/jpeg", size: wide.length }]));
  assert.equal(out.action === "refused" && out.code, "rules");
  assert.match(m.results.get(27)?.detail ?? "", /1000x400 \(ratio 2\.500\); instagram takes 0\.8 to 1\.91/u);
  const none = await w.poster.handle(claim(28, "text only", "instagram"));
  assert.match(none.action === "refused" ? none.detail : "", /needs at least 1 medium/u);
  const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ");
  const many = await w.poster.handle(claim(29, tags, "instagram", covers(1)));
  assert.match(many.action === "refused" ? many.detail : "", /31 hashtags; instagram allows 30/u);
  assert.equal(g.containers.size, 0);
});

test("the media host: the public URL must serve the approved bytes, else nothing is built", async () => {
  g.serveOtherBytes = true;
  const w = world();
  const out = await w.poster.handle(claim(30, "bytes", "facebook", covers(1)));
  assert.equal(out.action === "refused" && out.code, "media_host");
  assert.match(m.results.get(30)?.detail ?? "", /the public URL serves other bytes/u);
  assert.equal(g.photos.size, 0);
  const put = g.requests.find((r) => r.method === "PUT");
  assert.equal(put?.path.startsWith("/admin/social/"), true);
});

test("the token never appears in a URL (only debug_token's input_token), a log, a result, a verdict or the journal", async () => {
  g.echoTokenInErrors = true;
  g.publishFailBefore = 1; // an error answer that echoes the token, after the call
  const w = world();
  await w.poster.handle(claim(31, "Echo", "facebook", covers(1)));
  await w.poster.handle(claim(32, "Fine", "instagram", covers(1, 1)));
  m.awaiting.push({ draft_id: 33, kind: "outbound", message_external_id: "", body: "y", created_at: "", venue: "instagram", target: { kind: "post", ref: "" }, media: [] });
  await w.checker.runOnce();
  const leaky = g.requests.filter((r) => r.query.includes(TOKEN) && !(r.path.endsWith("/debug_token") && new URLSearchParams(r.query).get("input_token") === TOKEN && !new URLSearchParams(r.query).has("access_token")));
  assert.deepEqual(leaky.map((r) => r.path), []);
  assert.ok(g.requests.filter((r) => r.path.startsWith(`/${VERSION}`)).every((r) => r.auth === `Bearer ${TOKEN}`));
  assert.ok(g.requests.some((r) => r.path.endsWith("/debug_token")), "positive control: debug_token was called");
  assert.ok(w.logs.some((l) => l.includes("[redacted]")) || [...m.results.values()].some((r) => r.detail.includes("[redacted]")), "positive control: an echoing error was seen");
  assert.deepEqual(secretsSeen(w), []);
});

test("after the call a failed answer is never 'refused': read back by text, else unknown", async () => {
  g.publishFailBefore = 1; // 500 and NOT published
  const w = world();
  const out = await w.poster.handle(claim(34, "Five hundred", "facebook"));
  assert.equal(out.action, "unknown");
  assert.equal(m.results.has(34), false);
  assert.equal(g.publishCount(), 0);
});

test("lease: slow containers renew muster's lease; without renewal the call is refused unarmed", async () => {
  const slow = { pollStepMs: 30_000, pollTimeoutMs: 300_000 };
  g.defaultScript = ["IN_PROGRESS", "IN_PROGRESS", "IN_PROGRESS", "IN_PROGRESS", "FINISHED"];
  const w = world({ timing: slow });
  const out = await w.poster.handle(claim(35, "Slow but fine", "instagram", covers(1)));
  assert.equal(out.action, "posted");
  // ~120 s of polling, renewed at most every 45 s: the one renewal at ~60 s carries the call
  assert.equal(m.renewCalls.filter((id) => id === 35).length, 1);

  g.containers.clear();
  const w2 = world({ timing: slow, noRenew: true });
  const out2 = await w2.poster.handle(claim(36, "Slow, no renew", "instagram", covers(1, 1)));
  assert.equal(out2.action === "refused" && out2.code, "lease");
  assert.equal(w2.journal.everOpened(36), false);
  assert.equal(g.publishCount(), 1);
});

test("the API gate opens once: an adapter calling submit twice makes one call, and the outcome is unknown", async () => {
  let calls = 0;
  const base = makeMetaAdapter("instagram", { cfg: metaCfg(), now: () => clock.t, sleep: async () => undefined, timing: FAST_META });
  const rogue: ApiAdapter = {
    ...base,
    post: async (ctx: ApiPostContext): Promise<PostOutcome> => {
      await ctx.submit(async () => { calls++; return {}; });
      await ctx.submit(async () => { calls++; return {}; });
      return { phase: "clicked", state: "posted", ref: "u", detail: "" };
    },
  };
  const w = world({ instagram: rogue });
  const out = await w.poster.handle(claim(37, "twice?", "instagram", covers(1)));
  assert.equal(calls, 1);
  assert.equal(out.action, "unknown");
  assert.match(out.action === "unknown" ? out.detail : "", /opens once/u);
  assert.equal(m.results.has(37), false);
});

test("config: meta needs a pinned graph_version, one token source (file or env), and a media host template", () => {
  const base = {
    server_url: "https://muster.example.com",
    sites: { instagram: { account: IG } },
    meta: { graph_version: "v24.0", token_env: "META_TOKEN", media_host: { put_url: "https://media.example.com/admin/social/{sha256}.{ext}", public_url: "https://media.example.com/social/{sha256}.{ext}", auth_env: "MEDIA_AUTH" } },
  };
  const c = parseConfig(base);
  assert.equal(c.meta?.graph_version, "v24.0");
  assert.deepEqual(c.meta?.token, { env: "META_TOKEN" });
  assert.equal(c.sites.instagram?.min_gap_seconds, 3600);
  const bad = (patch: Record<string, unknown>, re: RegExp) => assert.throws(() => parseConfig({ ...base, meta: { ...base.meta, ...patch } }), re);
  bad({ graph_version: undefined }, /graph_version is required and pinned/u);
  bad({ graph_version: "latest" }, /graph_version is required and pinned/u);
  bad({ token_env: undefined }, /meta.token_file or meta.token_env is required/u);
  bad({ token_file: "/x" }, /not both/u);
  bad({ token: "EAA..." }, /unknown key meta.token$/u);
  bad({ media_host: { ...base.meta.media_host, put_url: "https://media.example.com/x.jpg" } }, /put_url is a URL template holding \{sha256\}/u);
  bad({ media_host: { ...base.meta.media_host, public_url: "http://media.example.com/{sha256}" } }, /must be https/u);
  assert.throws(() => parseConfig({ ...base, meta: undefined }), /meta is required for instagram\/facebook/u);
  assert.throws(() => parseConfig({ ...base, sites: { facebook: { account: "my-page" } } }), /numeric Page id/u);
});

// --- round-1 audit fixes ----------------------------------------------------

test("read-back: a GET of the id our own call returned is posted even when Meta shows other text; no text search after it", async () => {
  g.readBackText = "Meta rewrote this";
  const w = world();
  const out = await w.poster.handle(claim(40, "Our own id", "facebook", covers(1)));
  assert.equal(out.action, "posted");
  assert.equal(m.results.get(40)?.external_ref, g.posts[0]?.permalink);
  assert.match(m.results.get(40)?.detail ?? "", /its text differs from the approved body/u);
  assert.ok(w.logs.some((l) => /post \S+ reads back with a text other than the approved body/u.test(l)));
  const publishAt = g.requests.findIndex((r) => r.path.endsWith("/feed"));
  assert.ok(publishAt > 0);
  assert.deepEqual(g.requests.slice(publishAt + 1).filter((r) => r.path.endsWith("/posts")).map((r) => r.path), [], "no listing after the id read-back");
});

test("API venues refuse a body with leading or trailing whitespace, or a carriage return", async () => {
  const w = world();
  for (const [id, body, venue] of [[41, " lead", "facebook"], [42, "trail\n", "instagram"], [43, "a\r\nb", "facebook"]] as const) {
    const out = await w.poster.handle(claim(id, body, venue, covers(1, id)));
    assert.equal(out.action === "refused" && out.code, "rules", body);
    assert.match(out.action === "refused" ? out.detail : "", /rule exact-text/u, body);
  }
  assert.equal(g.hosted.size, 0);
});

test("API venues refuse an empty body, even with media", async () => {
  const w = world();
  for (const [id, venue] of [[44, "facebook"], [45, "instagram"]] as const) {
    const out = await w.poster.handle(claim(id, "", venue, covers(1, id)));
    assert.equal(out.action === "refused" && out.code, "rules", venue);
    assert.match(out.action === "refused" ? out.detail : "", /rule empty: \w+ needs text beside media/u, venue);
  }
  assert.equal(g.publishCount(), 0);
});

test("listings: no `since` is sent; time-based paging (a next link, no cursor) is incomplete; cursors are followed", async () => {
  // time-based paging with more than one page: the day cannot be read in full
  g.timePaging = true;
  g.pageSize = 1;
  for (let i = 0; i < 3; i++) g.addPost("instagram", `other ${i}`, T0 - 1000 * (i + 1));
  const w = world();
  const out = await w.poster.handle(claim(46, "Time paged", "instagram", covers(1)));
  assert.equal(out.action === "refused" && out.code, "page_not_loaded");
  assert.match(out.action === "refused" ? out.detail : "", /more pages than were read/u);
  // cursor paging: an exact match on the third page is adopted
  g.timePaging = false;
  const body = "On page three";
  const j = new Journal(journalPath());
  j.append({ t: "claimed", draft_id: 47, venue: "instagram", target_kind: "post", target_ref: "", body_sha256: sha256Hex(body), at: T0 });
  j.append({ t: "open", draft_id: 47, venue: "instagram", at: T0 });
  m.claimed.add(47);
  g.addPost("instagram", body, T0 - 3500);
  const w2 = world({ journal: new Journal(journalPath()) });
  await w2.poster.reconcile();
  assert.equal(m.results.get(47)?.ok, true);
  const listings = g.requests.filter((r) => r.path.endsWith(`/${IG}/media`) && r.method === "GET");
  assert.ok(listings.length >= 3, "positive control: several listing pages were read");
  assert.deepEqual(listings.filter((r) => new URLSearchParams(r.query).has("since")).length, 0);
});

test("app token: when configured it is used only for debug_token; the page token for everything else; a missing one refuses", async () => {
  const w = world({ appToken: true });
  const out = await w.poster.handle(claim(48, "With an app token", "facebook", covers(1)));
  assert.equal(out.action, "posted");
  assert.ok(g.debugAuth.length > 0);
  assert.ok(g.debugAuth.every((a) => a === `Bearer ${APP_TOKEN}`));
  const others = g.requests.filter((r) => r.path.startsWith(`/${VERSION}/`) && !r.path.endsWith("/debug_token"));
  assert.ok(others.length > 0 && others.every((r) => r.auth === `Bearer ${TOKEN}`));
  rmSync(join(dir.dir, "secrets", "app"));
  const out2 = await world({ appToken: true }).poster.handle(claim(49, "No app token file", "facebook"));
  assert.equal(out2.action === "refused" && out2.code, "token");
  assert.match(out2.action === "refused" ? out2.detail : "", /no app token in .*secrets\/app/u);
  assert.deepEqual(secretsSeen(w).concat([APP_TOKEN].filter((t) => JSON.stringify([...m.results.values()]).includes(t))), []);
});

test("instagram publishing limit: at the quota the draft is refused before anything is built; below it, it posts", async () => {
  g.quotaUsage = 100;
  const w = world();
  const out = await w.poster.handle(claim(50, "At the limit", "instagram", covers(1)));
  assert.equal(out.action === "refused" && out.code, "publish_limit");
  assert.match(m.results.get(50)?.detail ?? "", /used 100 of its 100 posts per 24 h/u);
  assert.equal(g.containers.size, 0);
  assert.equal(g.hosted.size, 0);
  g.quotaTotal = 50; // the quota is read from the answer, not assumed
  g.quotaUsage = 50;
  assert.equal((await w.poster.handle(claim(51, "Lower quota", "instagram", covers(1, 1)))).action, "refused");
  g.quotaUsage = 49;
  assert.equal((await w.poster.handle(claim(52, "Under the limit", "instagram", covers(1, 2)))).action, "posted");
  assert.equal((await w.poster.handle(claim(53, "Facebook has no such quota", "facebook", covers(1, 3)))).action, "posted");
});

test("a token without pages_show_list posts on both venues", async () => {
  g.scopes = ALL_SCOPES.filter((x) => x !== "pages_show_list");
  const w = world();
  assert.equal((await w.poster.handle(claim(54, "No show list IG", "instagram", covers(1)))).action, "posted");
  assert.equal((await w.poster.handle(claim(55, "No show list FB", "facebook", covers(1, 1)))).action, "posted");
});

test("the media PUT never follows a redirect", async () => {
  g.putRedirectTo = "/admin/social/elsewhere";
  const w = world();
  const out = await w.poster.handle(claim(56, "Redirected", "facebook", covers(1)));
  assert.equal(out.action === "refused" && out.code, "media_host");
  assert.equal(g.requests.filter((r) => r.path === "/admin/social/elsewhere").length, 0);
  assert.equal(g.photos.size, 0);
});

test("the lease is renewed during a slow read-back", async () => {
  g.publishDropAnswer = 1;
  g.hideNewerFromListings = 100;
  g.hideUntilMs = T0;
  const w = world({ timing: { readbackTries: 3, readbackStepMs: 50_000 } });
  const out = await w.poster.handle(claim(57, "Slow read-back", "instagram", covers(1)));
  assert.equal(out.action, "unknown");
  assert.ok(m.renewCalls.filter((id) => id === 57).length >= 1);
});

// --- Reels: a post whose single medium is an MP4 ------------------------------

/** One MP4 under media_root; returns the claim's media list. */
function reelMedia(salt = 0, name = `r${salt}`) {
  const b = mp4Bytes(salt);
  putMedia(join(dir.dir, "media"), `mod/${name}`, "mp4", b);
  return [{ ref: `mod/${name}`, sha256: sha256Hex(b), content_type: "video/mp4", size: b.length }];
}

const graphPaths = () => g.requests.filter((r) => r.path.startsWith(`/${VERSION}/`)).map((r) => `${r.method} ${r.path.slice(VERSION.length + 1)}`);

test("instagram reel: ONE REELS container with the hosted MP4, the exact caption and share_to_feed, then media_publish after the journal's open record", async () => {
  const w = world();
  const body = "A calmer morning, in 20 seconds.\n\n#morning";
  const out = await w.poster.handle(claim(60, body, "instagram", reelMedia(1)));
  assert.equal(out.action, "posted");
  assert.equal(g.containers.size, 1, "one container, no children");
  const c = [...g.containers.values()][0];
  assert.equal(c?.mediaType, "REELS");
  const form = g.containerForms[0] ?? {};
  assert.match(form["video_url"] ?? "", new RegExp(`^${g.url}/social/[0-9a-f]{64}\\.mp4$`, "u"));
  assert.equal(form["caption"], body, "the caption exactly as approved");
  assert.equal(form["share_to_feed"], "true");
  assert.equal(form["image_url"], undefined);
  assert.equal("is_ai_generated" in form, false, "no AI label unless configured");
  assert.equal(g.posts[0]?.text, body);
  assert.equal(g.posts[0]?.journalOpenAtPublish, true);
  assert.deepEqual(m.results.get(60), { ok: true, external_ref: g.posts[0]?.permalink, detail: `instagram post ${g.posts[0]?.id} read back` });
  assert.ok(g.requests.some((r) => r.method === "PUT" && r.path.endsWith(".mp4")), "the video went to the media host as .mp4");
});

test("instagram reel: a container in ERROR is rebuilt; ERROR on every build is refused before publishing, nothing armed", async () => {
  g.containerScripts = [["IN_PROGRESS", "ERROR"]];
  const w = world();
  const out = await w.poster.handle(claim(61, "Reel rebuilt", "instagram", reelMedia(2)));
  assert.equal(out.action, "posted");
  assert.equal([...g.containers.values()].filter((c) => c.mediaType === "REELS").length, 2, "built twice");
  assert.ok(w.logs.some((l) => /rebuilding the containers \(container \d+ is ERROR/u.test(l)));

  g.containers.clear();
  g.defaultScript = ["ERROR"];
  const w2 = world();
  const out2 = await w2.poster.handle(claim(62, "Reel never builds", "instagram", reelMedia(3)));
  assert.deepEqual([out2.action, out2.action === "refused" && out2.code], ["refused", "container_error"]);
  assert.match(out2.action === "refused" ? out2.detail : "", /no publishable container after 3 builds: container \d+ is ERROR/u);
  assert.equal(g.containers.size, 3);
  assert.equal(w2.journal.everOpened(62), false);
  assert.equal(g.publishCount(), 1);
});

test("instagram reel: a container still IN_PROGRESS at the poll timeout is refused, never published", async () => {
  g.defaultScript = ["IN_PROGRESS"];
  const w = world({ timing: { rebuilds: 0 } });
  const out = await w.poster.handle(claim(63, "Reel too slow", "instagram", reelMedia(4)));
  assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "container_error"]);
  assert.match(out.action === "refused" ? out.detail : "", /still in progress after 10s/u);
  assert.equal(w.journal.everOpened(63), false);
  assert.equal(g.publishCount(), 0);
  assert.equal(m.results.get(63)?.ok, false);
});

test("facebook reel: video_reels start, rupload of the hosted URL, upload complete, then finish after the journal's open record", async () => {
  const w = world();
  const body = "Our first Page reel.";
  const out = await w.poster.handle(claim(64, body, "facebook", reelMedia(5)));
  assert.equal(out.action, "posted");
  const v = [...g.videos.values()][0];
  assert.ok(v?.finished);
  assert.equal(v?.description, body, "the description exactly as approved");
  assert.equal(v?.aiGenerated, false);
  assert.equal(g.posts[0]?.journalOpenAtPublish, true);
  assert.equal(g.ruploads.length, 1);
  assert.equal(g.ruploads[0]?.auth, `OAuth ${TOKEN}`);
  assert.match(g.ruploads[0]?.fileUrl ?? "", new RegExp(`^${g.url}/social/[0-9a-f]{64}\\.mp4$`, "u"));
  assert.equal(g.ruploads[0]?.path, `/video-upload/${VERSION}/${v?.id}`);
  assert.deepEqual(m.results.get(64), { ok: true, external_ref: `https://www.facebook.com/reel/${v?.id}`, detail: `facebook reel ${v?.id} read back published` });
  const paths = graphPaths();
  assert.equal(paths.filter((p) => p.endsWith("/photos") || p.endsWith("/feed")).length, 0, "no photo, no feed post");
  const start = paths.indexOf(`POST /${PAGE}/video_reels`);
  const finish = paths.lastIndexOf(`POST /${PAGE}/video_reels`);
  assert.ok(start >= 0 && finish > start, "start before finish");
  assert.ok(paths.slice(start, finish).includes(`GET /${v?.id}`), "the upload status was polled before finish");
});

test("facebook reel: a failed rupload starts again; a video in error on every try is refused before finish, nothing armed", async () => {
  g.ruploadFail = 1;
  const w = world();
  const out = await w.poster.handle(claim(65, "Reel retried", "facebook", reelMedia(6)));
  assert.equal(out.action, "posted");
  assert.equal(g.videos.size, 2, "a second start after the failed upload");
  assert.ok(w.logs.some((l) => /starting the reel again \(rupload \d+: 500/u.test(l)));

  g.videos.clear();
  g.reelUploadScript = ["error"];
  const w2 = world();
  const out2 = await w2.poster.handle(claim(66, "Reel broken", "facebook", reelMedia(7)));
  assert.deepEqual([out2.action, out2.action === "refused" && out2.code], ["refused", "container_error"]);
  assert.match(out2.action === "refused" ? out2.detail : "", /no reel video ready to publish after 3 tries: video \d+ is error/u);
  assert.equal(w2.journal.everOpened(66), false);
  assert.equal([...g.videos.values()].filter((v) => v.finished).length, 0);
});

test("facebook reel: an upload that never completes is refused at the poll timeout", async () => {
  g.reelUploadScript = ["uploading"];
  const w = world({ timing: { rebuilds: 0 } });
  const out = await w.poster.handle(claim(67, "Reel stuck", "facebook", reelMedia(8)));
  assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "container_error"]);
  assert.match(out.action === "refused" ? out.detail : "", /still uploading after 10s/u);
  assert.equal(w.journal.everOpened(67), false);
});

test("facebook reel: finish answered but never read back as published is unknown (not reported); the next run adopts it from the Page's videos", async () => {
  g.reelPublishScript = ["processing"];
  const w = world();
  const out = await w.poster.handle(claim(68, "Reel still processing", "facebook", reelMedia(9)));
  assert.equal(out.action, "unknown");
  assert.match(out.action === "unknown" ? out.detail : "", /not read back as published: video \d+ is processing/u);
  assert.equal(m.results.has(68), false, "an unknown outcome is never reported as failed");
  assert.equal(w.poster.readyToClaim().ready, false);

  // still processing: the listing shows the video, but not as published: never adopted
  g.videoListedPublished = false;
  const w1 = world({ journal: new Journal(journalPath()) });
  await w1.poster.reconcile();
  assert.equal(phaseOf(w1.journal.get(68) as never), "unknown");
  assert.equal(m.results.has(68), false);
  assert.ok(w1.logs.some((l) => /has this exact text but is not published/u.test(l)));

  g.videoListedPublished = true;
  const w2 = world({ journal: new Journal(journalPath()) });
  await w2.poster.reconcile();
  const id = [...g.videos.keys()][0];
  assert.equal(phaseOf(w2.journal.get(68) as never), "posted");
  assert.equal(m.results.get(68)?.external_ref, `https://www.facebook.com/reel/${id}`);
  assert.equal(g.publishCount(), 1, "still one reel");
});

test("facebook reel: a lost finish answer is read back by the video id; an error after finish is unknown, never failed", async () => {
  g.publishDropAnswer = 1;
  const w = world();
  const out = await w.poster.handle(claim(69, "Reel answer lost", "facebook", reelMedia(10)));
  assert.equal(out.action, "posted");
  assert.match(m.results.get(69)?.detail ?? "", /^facebook reel \d+ read back published$/u);

  g.reelPublishScript = ["error"];
  const out2 = await world().poster.handle(claim(70, "Reel errors after finish", "facebook", reelMedia(11)));
  assert.equal(out2.action, "unknown");
  assert.equal(m.results.has(70), false);
});

test("reels: the AI label is sent on both venues only when configured", async () => {
  const w = world({ aiLabel: true });
  assert.equal((await w.poster.handle(claim(71, "AI reel IG", "instagram", reelMedia(12)))).action, "posted");
  assert.equal((await w.poster.handle(claim(72, "AI reel FB", "facebook", reelMedia(13)))).action, "posted");
  assert.equal(g.containerForms[0]?.["is_ai_generated"], "true");
  assert.equal([...g.videos.values()][0]?.aiGenerated, true);
});

/** The form of every POST to a Graph path ending in `suffix`. */
const graphForms = (suffix: string) => g.requests
  .filter((r) => r.method === "POST" && r.path.startsWith(`/${VERSION}/`) && r.path.endsWith(suffix))
  .map((r) => Object.fromEntries(new URLSearchParams(r.body)));

test("instagram AI label: on the single IMAGE container and the CAROUSEL container, never on a carousel child", async () => {
  const w = world({ aiLabel: true });
  assert.equal((await w.poster.handle(claim(73, "AI image", "instagram", covers(1)))).action, "posted");
  assert.equal((await w.poster.handle(claim(74, "AI carousel", "instagram", covers(3, 1)))).action, "posted");
  const forms = g.containerForms;
  assert.equal(forms.length, 5, "one image container, three children, one carousel");
  const single = forms[0] ?? {};
  assert.equal(single["caption"], "AI image");
  assert.equal(single["is_ai_generated"], "true");
  const children = forms.filter((f) => f["is_carousel_item"] === "true");
  assert.equal(children.length, 3);
  assert.ok(children.every((f) => !("is_ai_generated" in f)), "Meta: not available for carousel children");
  const carousel = forms.find((f) => f["media_type"] === "CAROUSEL") ?? {};
  assert.equal(carousel["caption"], "AI carousel");
  assert.equal(carousel["is_ai_generated"], "true");
  assert.equal(g.publishCount("instagram"), 2);
});

test("AI label off (the default): no is_ai_generated on any Instagram container or any Facebook call", async () => {
  const w = world();
  assert.equal((await w.poster.handle(claim(75, "Plain image", "instagram", covers(1)))).action, "posted");
  assert.equal((await w.poster.handle(claim(76, "Plain carousel", "instagram", covers(2, 2)))).action, "posted");
  assert.equal((await w.poster.handle(claim(77, "Plain reel", "instagram", reelMedia(16)))).action, "posted");
  assert.equal((await w.poster.handle(claim(78, "Plain FB", "facebook", covers(2, 3)))).action, "posted");
  assert.equal((await w.poster.handle(claim(79, "Plain FB reel", "facebook", reelMedia(17)))).action, "posted");
  assert.equal(g.containerForms.length, 1 + 3 + 1, "positive control: every IG container was seen");
  assert.ok(g.containerForms.every((f) => !("is_ai_generated" in f)));
  const fb = [...graphForms(`/${PAGE}/photos`), ...graphForms(`/${PAGE}/feed`), ...graphForms(`/${PAGE}/video_reels`)];
  assert.equal(fb.length, 2 + 1 + 2, "positive control: two photos, one feed, reel start+finish");
  assert.ok(fb.every((f) => !("is_ai_generated" in f)));
  assert.equal([...g.videos.values()][0]?.aiGenerated, false);
});

test("facebook AI label: Page photo posts carry none — Meta documents no is_ai_generated on /photos or /feed", async () => {
  const w = world({ aiLabel: true });
  assert.equal((await w.poster.handle(claim(82, "AI FB photos", "facebook", covers(2, 4)))).action, "posted");
  const fb = [...graphForms(`/${PAGE}/photos`), ...graphForms(`/${PAGE}/feed`)];
  assert.equal(fb.length, 3, "positive control: two photos, one feed");
  assert.ok(fb.every((f) => !("is_ai_generated" in f)));
});

test("reels: two videos, or a video with an image, are refused on both venues; a JPEG carousel still posts as before", async () => {
  const w = world();
  const two = [...reelMedia(14, "two-a"), ...reelMedia(15, "two-b")];
  const mixed = [...reelMedia(16, "mix-v"), ...covers(1, 20)];
  let id = 74;
  for (const venue of ["instagram", "facebook"] as const) {
    const a = await w.poster.handle(claim(id++, `two videos ${venue}`, venue, two));
    assert.equal(a.action === "refused" && a.code, "rules", venue);
    assert.match(a.action === "refused" ? a.detail : "", new RegExp(`2 videos; a ${venue} post takes at most 1`, "u"));
    const b = await w.poster.handle(claim(id++, `video and image ${venue}`, venue, mixed));
    assert.equal(b.action === "refused" && b.code, "rules", venue);
    assert.match(b.action === "refused" ? b.detail : "", /rule media-mix/u);
  }
  assert.equal(g.hosted.size, 0, "nothing was uploaded");
  assert.equal(g.videos.size + g.containers.size, 0);

  const c = await w.poster.handle(claim(80, "Carousel unchanged", "instagram", covers(3, 21)));
  const f = await w.poster.handle(claim(81, "FB photos unchanged", "facebook", covers(2, 22)));
  assert.deepEqual([c.action, f.action], ["posted", "posted"]);
  assert.ok(!g.containerForms.some((x) => x["media_type"] === "REELS"));
  assert.equal(g.videos.size, 0);
  assert.equal(g.ruploads.length, 0);
});

test("reels: the adapter refuses a video among several media even if the rules let it through", async () => {
  const a = makeMetaAdapter("facebook", { cfg: metaCfg(), now: () => clock.t, sleep: async () => undefined, timing: FAST_META });
  const vid = { ref: "mod/v", bytes: mp4Bytes(1), contentType: "video/mp4", size: 13, sha256: sha256Hex(mp4Bytes(1)) };
  const img = { ref: "mod/i", bytes: jpegSized(1080, 1350), contentType: "image/jpeg", size: 1, sha256: "x" };
  const out = await a.post({ body: "b", bodySha256: sha256Hex("b"), media: [vid, img], target: { kind: "post", ref: "" }, account: PAGE,
    submit: async () => { throw new Error("never"); }, keepAlive: async () => undefined, log: () => undefined });
  assert.deepEqual([out.phase, out.phase === "refused" && out.code], ["refused", "media_count"]);
  assert.equal(g.requests.length, 0);
});

test("reel rules: MP4 up to MAX_REEL_BYTES (100 MiB) on both venues; one byte more is refused; other video types are refused", () => {
  assert.equal(MAX_REEL_BYTES, 100 * 1024 * 1024);
  const cfg = { enabled: true, allowMentions: false };
  for (const venue of ["instagram", "facebook"] as const) {
    const a = makeMetaAdapter(venue, { cfg: metaCfg(), now: () => clock.t, sleep: async () => undefined });
    const d = (size: number, contentType = "video/mp4") => checkDraft({ venue, target: { kind: "post", ref: "" }, body: "reel", media: [{ ref: "mod/v", contentType, size }] }, a, cfg);
    assert.deepEqual(d(MAX_REEL_BYTES), [], venue);
    assert.deepEqual(d(MAX_REEL_BYTES + 1).map((v) => v.rule), ["media-size"], venue);
    assert.deepEqual(d(1000, "video/quicktime").map((v) => v.rule), ["media-type"], venue);
  }
});

test("config: meta.rupload_url and meta.label_ai_generated", () => {
  const base = {
    server_url: "https://muster.example.com",
    sites: { facebook: { account: PAGE } },
    meta: { graph_version: "v24.0", token_env: "META_TOKEN", media_host: { put_url: "https://media.example.com/admin/social/{sha256}.{ext}", public_url: "https://media.example.com/social/{sha256}.{ext}" } },
  };
  const c = parseConfig(base);
  assert.equal(c.meta?.rupload_url, undefined, "default: Meta's rupload host");
  assert.equal(c.meta?.label_ai_generated, undefined);
  const c2 = parseConfig({ ...base, meta: { ...base.meta, rupload_url: "https://rupload.example.com/", label_ai_generated: true } });
  assert.equal(c2.meta?.rupload_url, "https://rupload.example.com");
  assert.equal(c2.meta?.label_ai_generated, true);
  assert.throws(() => parseConfig({ ...base, meta: { ...base.meta, rupload_url: "http://rupload.example.com" } }), /must be https/u);
  assert.throws(() => parseConfig({ ...base, meta: { ...base.meta, label_ai_generated: "yes" } }), /label_ai_generated/u);
});
