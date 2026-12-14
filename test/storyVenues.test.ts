// The story-only venues (instagram_story, facebook_story) end to end: a fake
// muster, the real journal on disk, real media files, the real poster and
// checker, against the fake Graph API and media host. A draft there is ONE
// medium published as a story on the same account as instagram / facebook,
// with no feed post, through the post's own gate; its body is never sent.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { Journal, phaseOf } from "../src/journal.ts";
import { MusterClient, type Claim } from "../src/muster/client.ts";
import { Poster } from "../src/poster.ts";
import { Checker } from "../src/checker.ts";
import { sha256Hex } from "../src/media.ts";
import { makeMetaAdapter, type MetaTiming } from "../src/sites/meta.ts";
import { parseConfig, type MetaConfig } from "../src/config.ts";
import type { ApiAdapter } from "../src/sites/types.ts";
import { FakeMuster, TOKEN as MUSTER_TOKEN } from "./helpers/fakeMuster.ts";
import { FakeGraph, IG, PAGE, TOKEN, MEDIA_AUTH, VERSION } from "./helpers/fakeGraph.ts";
import { jpegSized, mp4Bytes, pngBytes, putMedia, site, tmp, webpBytes } from "./helpers/env.ts";

const T0 = Date.UTC(2026, 0, 2, 17, 30);
const FAST_META: MetaTiming = Object.freeze({
  requestTimeoutMs: 5_000, pollStepMs: 1_000, pollTimeoutMs: 10_000, rebuilds: 2,
  readbackTries: 2, readbackStepMs: 1_000, sinceSlackMs: 120_000, maxPages: 5,
});

type V = "instagram" | "facebook" | "instagram_story" | "facebook_story";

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
  dir = tmp("story-venues-");
  mkdirSync(join(dir.dir, "secrets"), { recursive: true });
  writeFileSync(join(dir.dir, "secrets", "token"), TOKEN + "\n", { mode: 0o600 });
  writeFileSync(join(dir.dir, "secrets", "media"), MEDIA_AUTH + "\n", { mode: 0o600 });
});
afterEach(async () => {
  await m.stop();
  await g.stop();
  dir.done();
});

function metaCfg(o: { story?: boolean } = {}): MetaConfig {
  return {
    graph_version: VERSION,
    graph_url: g.url,
    rupload_url: g.url,
    ...(o.story ? { share_to_story: true } : {}),
    token: { file: join(dir.dir, "secrets", "token") },
    media_host: {
      put_url: `${g.url}/admin/social/{sha256}.{ext}`,
      public_url: `${g.url}/social/{sha256}.{ext}`,
      auth_header: "X-Media-Auth",
      auth: { file: join(dir.dir, "secrets", "media") },
    },
  };
}

const journalPath = () => join(dir.dir, "state", "journal.jsonl");

/** The story venues are configured unless `storyVenues: false`. */
function world(o: { journal?: Journal; story?: boolean; storyVenues?: boolean; noRenew?: boolean; timing?: Partial<MetaTiming> } = {}) {
  const deps = { cfg: metaCfg({ story: !!o.story }), now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; }, timing: { ...FAST_META, ...o.timing } };
  const withStories = o.storyVenues !== false;
  const adapters: Partial<Record<V, ApiAdapter>> = {
    instagram: makeMetaAdapter("instagram", deps),
    facebook: makeMetaAdapter("facebook", deps),
    ...(withStories ? { instagram_story: makeMetaAdapter("instagram_story", deps), facebook_story: makeMetaAdapter("facebook_story", deps) } : {}),
  };
  const sites = { instagram: site(IG), facebook: site(PAGE), ...(withStories ? { instagram_story: site(IG), facebook_story: site(PAGE) } : {}) };
  const logs: string[] = [];
  const journal = o.journal ?? new Journal(journalPath());
  g.journalPath = journalPath();
  const client = new MusterClient({ baseUrl: m.url, token: MUSTER_TOKEN, sleep: async () => undefined, attempts: 3 });
  const sink = o.noRenew ? { result: client.result.bind(client) } : client;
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

/** A 9:16 JPEG (a WhatsApp Status image) under media_root. */
function image(salt: number, w = 1080, h = 1920) {
  const b = jpegSized(w, h, salt);
  putMedia(join(dir.dir, "media"), `st/i${salt}`, "jpg", b);
  return { ref: `st/i${salt}`, sha256: sha256Hex(b), content_type: "image/jpeg", size: b.length };
}
function png(salt: number) {
  const b = pngBytes(salt);
  putMedia(join(dir.dir, "media"), `st/p${salt}`, "png", b);
  return { ref: `st/p${salt}`, sha256: sha256Hex(b), content_type: "image/png", size: b.length };
}
function webp(salt: number) {
  const b = webpBytes(salt);
  putMedia(join(dir.dir, "media"), `st/w${salt}`, "webp", b);
  return { ref: `st/w${salt}`, sha256: sha256Hex(b), content_type: "image/webp", size: b.length };
}
function video(salt: number) {
  const b = mp4Bytes(salt);
  putMedia(join(dir.dir, "media"), `st/v${salt}`, "mp4", b);
  return { ref: `st/v${salt}`, sha256: sha256Hex(b), content_type: "video/mp4", size: b.length };
}

function claim(id: number, body: string, venue: V, media: Claim["media"]): Claim {
  m.claimed.add(id);
  g.draftForText.set(body, id);
  return {
    draft_id: id, kind: "outbound", message_external_id: "", body, body_sha256: sha256Hex(body),
    approved_at: "2026-01-01T00:00:00Z", venue, target: { kind: "post", ref: "" }, media,
  };
}

const recordsOf = (id: number) => {
  let raw = "";
  try {
    raw = readFileSync(journalPath(), "utf8");
  } catch {
    raw = "";
  }
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { t: string; draft_id: number; state?: string }).filter((r) => r.draft_id === id);
};
const hostedUrl = (sha: string, ext: string) => `${g.url}/social/${sha}.${ext}`;
const graphForms = (suffix: string) => g.requests
  .filter((r) => r.method === "POST" && r.path === `/${VERSION}${suffix}`)
  .map((r) => Object.fromEntries(new URLSearchParams(r.body).entries()));
const storyCalls = () => g.requests.filter((r) => r.method === "POST" && (/\/(photo_stories|video_stories)$/u.test(r.path)
  || new URLSearchParams(r.body).get("media_type") === "STORIES"));
/** Every publishing call of any kind (a feed post, a Reel, a story). */
const publishCalls = () => g.requests.filter((r) => r.method === "POST" && (/\/(media_publish|feed|photo_stories)$/u.test(r.path)
  || (/\/(video_reels|video_stories)$/u.test(r.path) && new URLSearchParams(r.body).get("upload_phase") === "finish")));

// ---------------------------------------------------------------------------

test("story venues are off unless configured: refused at the check and the claim, nothing reaches Meta", async () => {
  // config: no sites.<story venue> means none is configured
  const base = {
    server_url: "https://muster.example.com",
    sites: { instagram: { account: IG }, facebook: { account: PAGE } },
    meta: { graph_version: "v24.0", token_env: "META_TOKEN", media_host: { put_url: "https://media.example.com/a/{sha256}.{ext}", public_url: "https://media.example.com/s/{sha256}.{ext}" } },
  };
  assert.deepEqual(Object.keys(parseConfig(base).sites).sort(), ["facebook", "instagram"]);

  const w = world({ storyVenues: false });
  const media = [image(1)];
  m.awaiting.push({ draft_id: 1, kind: "outbound", message_external_id: "", body: "x", created_at: "", venue: "instagram_story", target: { kind: "post", ref: "" }, media: media.map((x) => ({ ref: x.ref, uploaded: false })) });
  const v = await w.checker.runOnce();
  assert.deepEqual(v.map((x) => x.verdict), ["refused"]);
  assert.match(m.verdicts.get(1)?.detail ?? "", /venue "instagram_story" is not a site this plugin posts to \(enabled: unknown venue\)/u);
  for (const [id, venue] of [[2, "instagram_story"], [3, "facebook_story"]] as const) {
    const out = await w.poster.handle(claim(id, "Off", venue, media));
    assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "rules"], venue);
  }
  assert.equal(g.requests.length, 0, "nothing reached the Graph API or the media host");

  // positive control: the same draft on a world WITH the venue configured posts
  const w2 = world();
  assert.equal((await w2.poster.handle(claim(4, "On", "instagram_story", media))).action, "posted");
  assert.equal(g.stories.length, 1);
});

test("instagram_story image: ONE STORIES container of the hosted JPEG, no caption, polled, published after the journal's open record; no feed post", async () => {
  const w = world();
  const media = [image(2)];
  const out = await w.poster.handle(claim(10, "The WhatsApp Status caption", "instagram_story", media));
  assert.equal(out.action, "posted");
  assert.equal(g.publishCount(), 0, "no feed post");
  assert.equal(g.stories.length, 1);
  const st = g.stories[0];
  assert.deepEqual([st?.venue, st?.kind, st?.url], ["instagram", "image", hostedUrl(media[0]?.sha256 ?? "", "jpg")]);
  assert.deepEqual(g.containerForms, [{ media_type: "STORIES", image_url: hostedUrl(media[0]?.sha256 ?? "", "jpg") }], "no caption, no other field");
  const c = [...g.containers.values()][0];
  assert.ok((c?.polls ?? 0) >= 1, "the container was polled");
  assert.equal(st?.opensAtPublish, 1, "the post's open record was on disk before media_publish");
  assert.equal(st?.storyOpensAtPublish, 0, "no story_open: the story IS the post");
  assert.deepEqual(recordsOf(10).map((r) => r.t), ["claimed", "open", "outcome", "reported"]);
  assert.deepEqual(m.results.get(10), { ok: true, external_ref: st?.id, detail: `instagram story ${st?.id} (text not published)` });
  assert.equal(w.poster.readyToClaim().ready, true);
});

test("instagram_story video: a STORIES container with video_url, polled to FINISHED, then media_publish", async () => {
  g.containerScripts = [["IN_PROGRESS", "IN_PROGRESS", "FINISHED"]];
  const w = world();
  const media = [video(3)];
  assert.equal((await w.poster.handle(claim(11, "A status video", "instagram_story", media))).action, "posted");
  const st = g.stories[0];
  assert.deepEqual([g.stories.length, st?.kind, st?.url], [1, "video", hostedUrl(media[0]?.sha256 ?? "", "mp4")]);
  assert.deepEqual(g.containerForms, [{ media_type: "STORIES", video_url: hostedUrl(media[0]?.sha256 ?? "", "mp4") }]);
  assert.equal([...g.containers.values()][0]?.polls, 3, "polled through IN_PROGRESS to FINISHED");
  assert.equal(st?.opensAtPublish, 1);
  assert.equal(g.publishCount(), 0);
  assert.deepEqual(m.results.get(11), { ok: true, external_ref: st?.id, detail: `instagram story ${st?.id} (text not published)` });
});

test("facebook_story photo: an unpublished photo of the hosted image, then photo_stories with its photo_id; no /feed", async () => {
  const w = world();
  const media = [png(4)];
  assert.equal((await w.poster.handle(claim(12, "A Page status", "facebook_story", media))).action, "posted");
  const st = g.stories[0];
  assert.deepEqual([g.stories.length, st?.venue, st?.kind, st?.url], [1, "facebook", "image", hostedUrl(media[0]?.sha256 ?? "", "png")]);
  assert.deepEqual(graphForms(`/${PAGE}/photos`), [{ url: hostedUrl(media[0]?.sha256 ?? "", "png"), published: "false" }]);
  assert.deepEqual(graphForms(`/${PAGE}/photo_stories`), [{ photo_id: [...g.photos.keys()][0] }]);
  assert.deepEqual(graphForms(`/${PAGE}/feed`), [], "no feed post");
  assert.equal(st?.opensAtPublish, 1);
  assert.deepEqual(m.results.get(12), { ok: true, external_ref: st?.id, detail: `facebook story ${st?.id} (text not published)` });
});

test("facebook_story video: video_stories start, rupload of the hosted URL, upload complete, then finish", async () => {
  const w = world();
  const media = [video(5)];
  assert.equal((await w.poster.handle(claim(13, "A Page status video", "facebook_story", media))).action, "posted");
  const st = g.stories[0];
  const sv = [...g.videos.values()].find((v) => v.story);
  assert.deepEqual([g.stories.length, st?.venue, st?.kind, st?.url], [1, "facebook", "video", hostedUrl(media[0]?.sha256 ?? "", "mp4")]);
  assert.deepEqual(graphForms(`/${PAGE}/video_stories`), [{ upload_phase: "start" }, { upload_phase: "finish", video_id: sv?.id }]);
  assert.deepEqual([g.ruploads.length, g.ruploads[0]?.fileUrl, g.ruploads[0]?.auth], [1, hostedUrl(media[0]?.sha256 ?? "", "mp4"), `OAuth ${TOKEN}`]);
  assert.deepEqual(graphForms(`/${PAGE}/video_reels`), [], "not a Reel");
  assert.equal(st?.opensAtPublish, 1);
  assert.deepEqual(m.results.get(13), { ok: true, external_ref: st?.id, detail: `facebook story ${st?.id} (text not published)` });
});

test("the body is never sent to Meta on a story venue (positive control: a feed post's body is seen by the same detector)", async () => {
  const w = world();
  // what a request "carries": its path, query and form body, and rupload's
  // file_url header, each also URL-decoded up to three times (a body nested in
  // a URL inside a form is encoded twice)
  const decode = (x: string) => {
    try {
      return decodeURIComponent(x.replaceAll("+", " "));
    } catch {
      return x;
    }
  };
  const carries = (text: string) => {
    const raw = [...g.requests.map((r) => `${r.path}${r.query}\n${r.body}`), ...g.ruploads.map((r) => r.fileUrl ?? "")];
    const hay = raw.flatMap((x) => [x, decode(x), decode(decode(x)), decode(decode(decode(x)))]).join("\n");
    return hay.includes(text);
  };
  const feedBody = "Visible caption QX7 on the feed";
  assert.equal((await w.poster.handle(claim(20, feedBody, "instagram", [image(6, 1080, 1350)]))).action, "posted");
  assert.equal(carries(feedBody), true, "positive control: a feed post's caption is seen");

  const bodies = ["Status body ZK1 never published", "Status body ZK2 never published", "Status body ZK3 never published", "Status body ZK4 never published"];
  const cases: [number, V, NonNullable<Claim["media"]>][] = [[21, "instagram_story", [image(7)]], [22, "instagram_story", [video(8)]], [23, "facebook_story", [image(9)]], [24, "facebook_story", [video(10)]]];
  for (const [i, [id, venue, media]] of cases.entries()) {
    assert.equal((await w.poster.handle(claim(id, bodies[i] as string, venue, media))).action, "posted", venue);
  }
  assert.equal(g.stories.length, 4);
  assert.deepEqual(bodies.filter(carries), [], "no story venue's body reached any request");
});

test("one medium only: two images, an image and a video, none, or the wrong type are refused at the check and the claim; nothing reaches Meta", async () => {
  const w = world();
  const cases: [V, NonNullable<Claim["media"]>, RegExp][] = [
    ["instagram_story", [image(30), image(31)], /rule media-count: 2 images; a instagram_story post takes at most 1/u],
    ["facebook_story", [image(32), video(33)], /rule media-mix: facebook_story does not mix images and a video in one post/u],
    ["facebook_story", [video(34), video(35)], /rule media-count: 2 videos; a facebook_story post takes at most 1/u],
    ["instagram_story", [], /rule media-count: a instagram_story post needs at least 1 medium/u],
    ["instagram_story", [png(36)], /rule media-type: st\/p36 is image\/png; a instagram_story post takes image\/jpeg, video\/mp4/u],
    ["facebook_story", [webp(37)], /rule media-type: st\/w37 is image\/webp; a facebook_story post takes image\/jpeg, image\/png, video\/mp4/u],
  ];
  let id = 30;
  for (const [venue, media, why] of cases) {
    m.awaiting.push({ draft_id: id, kind: "outbound", message_external_id: "", body: "b", created_at: "", venue, target: { kind: "post", ref: "" }, media: media.map((x) => ({ ref: x.ref, uploaded: false })) });
    const ev = await w.checker.evaluate(m.awaiting.at(-1) as never);
    assert.equal(ev.verdict, "refused", `${venue} ${media.length}`);
    assert.match(ev.verdict === "refused" ? ev.detail : "", why);
    const out = await w.poster.handle(claim(id + 100, `b${id}`, venue, media));
    assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "rules"]);
    assert.match(out.action === "refused" ? out.detail : "", why);
    id++;
  }
  assert.equal(g.requests.length, 0, "nothing reached the Graph API or the media host");
  // the body's own rules do not apply: it is not published (a mention, 40 hashtags, trailing space)
  m.awaiting.push({ draft_id: 99, kind: "outbound", message_external_id: "", body: "@someone " + "#t ".repeat(40), created_at: "", venue: "instagram_story", target: { kind: "post", ref: "" }, media: [{ ref: image(38).ref, uploaded: false }] });
  const ok = await w.checker.evaluate(m.awaiting.at(-1) as never);
  assert.deepEqual(ok, { draftId: 99, verdict: "sendable" });
});

test("one medium only: the adapter refuses two media even if the rules let them through", async () => {
  const a = makeMetaAdapter("instagram_story", { cfg: metaCfg(), now: () => clock.t, sleep: async () => undefined, timing: FAST_META });
  const one = { ref: "st/a", bytes: jpegSized(1080, 1920, 1), contentType: "image/jpeg", size: 40, sha256: sha256Hex(jpegSized(1080, 1920, 1)) };
  const two = { ...one, ref: "st/b" };
  const out = await a.post({ body: "b", bodySha256: sha256Hex("b"), media: [one, two], target: { kind: "post", ref: "" }, account: IG,
    submit: async () => { throw new Error("never"); }, keepAlive: async () => undefined, log: () => undefined });
  assert.deepEqual([out.phase, out.phase === "refused" && out.code], ["refused", "media_count"]);
  assert.match(out.phase === "refused" ? out.detail : "", /^2 media; a instagram_story post is exactly one image or one video$/u);
  assert.equal(g.requests.length, 0);
});

test("a crash after the open record (no outcome): unknown, never reported, never re-published, never adopted", async () => {
  const body = "Crashed mid-story";
  const j = new Journal(journalPath());
  j.append({ t: "claimed", draft_id: 40, venue: "instagram_story", target_kind: "post", target_ref: "", body_sha256: sha256Hex(body), at: T0 });
  j.append({ t: "open", draft_id: 40, venue: "instagram_story", at: T0 + 1000 });
  m.claimed.add(40);
  const w = world({ journal: new Journal(journalPath()) });
  await w.poster.reconcile();
  assert.equal(phaseOf(w.journal.get(40) as never), "open");
  assert.equal(m.results.has(40), false, "an unknown outcome is never reported (so never nothing_sent)");
  assert.ok(w.logs.some((l) => /draft 40: still unknown on instagram_story: a instagram_story post carries no text, so it cannot be matched to its draft/u.test(l)));
  assert.equal(w.poster.readyToClaim().ready, false, "claiming is held until the owner resolves it");
  // the same draft again is not attempted, and nothing at all reached Meta
  assert.equal((await w.poster.handle(claim(40, body, "instagram_story", [image(40)]))).action, "already-attempted");
  assert.deepEqual([g.stories.length, storyCalls().length], [0, 0]);
  // the owner settles it
  await w.poster.resolve(40, "posted", "17999");
  assert.deepEqual(m.results.get(40), { ok: true, external_ref: "17999", detail: "the owner confirmed it was posted" });
});

test("a publish call that fails or whose answer is lost: unknown, not reported, the venue paused, not retried", async () => {
  g.storyFail = 1; // the publishing call answers 500 after the gate
  const w = world();
  const out = await w.poster.handle(claim(41, "Publish fails", "facebook_story", [image(41)]));
  assert.equal(out.action, "unknown");
  assert.match(out.action === "unknown" ? out.detail : "", /^facebook_story: the story call failed or its answer was lost: POST \/\d+\/photo_stories: 500 .*; a story carries no text to match it by, so it is never adopted: resolve it by hand$/u);
  assert.equal(m.results.has(41), false);
  assert.deepEqual(recordsOf(41).map((r) => r.t), ["claimed", "open", "outcome"]);
  assert.equal(recordsOf(41)[2]?.state, "unknown");
  assert.equal(graphForms(`/${PAGE}/photo_stories`).length, 1, "called once, never retried");
  const again = await w.poster.handle(claim(42, "Another status", "facebook_story", [image(42)]));
  assert.equal(again.action === "refused" && again.code, "venue_paused");
  assert.equal(graphForms(`/${PAGE}/photo_stories`).length, 1);
  // a fresh process does not adopt it
  const w2 = world({ journal: new Journal(journalPath()) });
  await w2.poster.reconcile();
  assert.equal(m.results.has(41), false);
});

test("a failure before the publishing call is refused with nothing_sent; a post venue's refusal is unchanged (no nothing_sent)", async () => {
  // the story container is in ERROR: shareStory makes no rebuild, nothing is published
  g.containerScripts = [["ERROR"]];
  const w = world();
  const out = await w.poster.handle(claim(50, "Container errors", "instagram_story", [image(50)]));
  assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "container_error"]);
  assert.equal(w.journal.everOpened(50), false);
  const r = m.results.get(50);
  assert.equal(r?.ok, false);
  assert.equal(r?.nothing_sent, true);
  assert.match(r?.detail ?? "", /^not sent: instagram_story: story container \d+ is ERROR: /u);
  assert.equal(publishCalls().length, 0);

  // the media host serves other bytes: refused before anything is made
  g.serveOtherBytes = true;
  const out2 = await w.poster.handle(claim(51, "Wrong bytes", "facebook_story", [video(51)]));
  assert.deepEqual([out2.action, out2.action === "refused" && out2.code], ["refused", "media_host"]);
  assert.equal(m.results.get(51)?.nothing_sent, true);
  assert.equal(g.videos.size, 0);
  g.serveOtherBytes = false;

  // a story venue's rules refusal also says nothing_sent
  await w.poster.handle(claim(52, "Two", "facebook_story", [image(52), image(53)]));
  assert.equal(m.results.get(52)?.nothing_sent, true);

  // scope: an instagram post refusal keeps its old result shape
  g.containerScripts = [["ERROR"], ["ERROR"], ["ERROR"]];
  const out3 = await w.poster.handle(claim(53, "Feed post errors", "instagram", [image(54, 1080, 1350)]));
  assert.equal(out3.action === "refused" && out3.code, "container_error");
  assert.equal("nothing_sent" in (m.results.get(53) ?? {}), false);
  assert.equal(publishCalls().length, 0);
});

test("the lease is checked before the publishing call: a slow container is refused unarmed, nothing_sent", async () => {
  g.containerScripts = [[...Array.from({ length: 100 }, () => "IN_PROGRESS" as const), "FINISHED"]];
  const w = world({ noRenew: true, timing: { pollTimeoutMs: 200_000 } });
  const out = await w.poster.handle(claim(55, "Slow story", "instagram_story", [image(55)]));
  assert.deepEqual([out.action, out.action === "refused" && out.code], ["refused", "lease"]);
  assert.equal(w.journal.everOpened(55), false);
  assert.equal(m.results.get(55)?.nothing_sent, true);
  assert.equal(g.stories.length, 0);
});

test("meta.share_to_story does not apply to story venues: one story per draft, no story of a story", async () => {
  const w = world({ story: true });
  assert.equal(w.adapters.instagram_story?.sharesStories, undefined);
  const cases: [number, V, NonNullable<Claim["media"]>][] = [[60, "instagram_story", [image(60)]], [61, "instagram_story", [video(61)]], [62, "facebook_story", [image(62)]], [63, "facebook_story", [video(63)]]];
  for (const [id, venue, media] of cases) {
    assert.equal((await w.poster.handle(claim(id, `Story ${id}`, venue, media))).action, "posted");
    assert.deepEqual(recordsOf(id).map((r) => r.t), ["claimed", "open", "outcome", "reported"], venue);
    assert.match(m.results.get(id)?.detail ?? "", /^(instagram|facebook) story \d+(_\d+)? \(text not published\)$/u);
  }
  assert.equal(g.stories.length, 4, "one story per draft");
  assert.equal(storyCalls().length, 2 + 1 + 2, "IG: one STORIES container each; FB: one photo_stories, one start + one finish");
  // positive control: the same flag DOES add a story to an instagram post
  assert.equal((await w.poster.handle(claim(64, "Feed post", "instagram", [image(64, 1080, 1350)]))).action, "posted");
  assert.equal(g.stories.length, 5);
  assert.match(m.results.get(64)?.detail ?? "", /; story \d+$/u);
});

test("config: story venues are sites like instagram/facebook — numeric account, meta required, unknown keys still refused", () => {
  const meta = { graph_version: "v24.0", token_env: "META_TOKEN", media_host: { put_url: "https://media.example.com/a/{sha256}.{ext}", public_url: "https://media.example.com/s/{sha256}.{ext}" } };
  const base = { server_url: "https://muster.example.com", meta };
  const c = parseConfig({ ...base, sites: { instagram_story: { account: IG }, facebook_story: { account: PAGE, enabled: false } } });
  assert.deepEqual(c.sites.instagram_story, { enabled: true, account: IG, min_gap_seconds: 3600, allow_mentions: false });
  assert.equal(c.sites.facebook_story?.enabled, false);
  assert.equal(c.sites.instagram, undefined, "a story venue needs no feed venue");
  assert.throws(() => parseConfig({ ...base, sites: { instagram_story: { account: IG, caption: true } } }), /unknown key sites\.instagram_story\.caption/u);
  assert.throws(() => parseConfig({ ...base, sites: { facebook_story: { account: PAGE, share_to_story: true } } }), /unknown key sites\.facebook_story\.share_to_story/u);
  assert.throws(() => parseConfig({ ...base, sites: { instagram_stories: { account: IG } } }), /unknown site sites\.instagram_stories \(known: x, linkedin, instagram, facebook, instagram_story, facebook_story\)/u);
  assert.throws(() => parseConfig({ ...base, sites: { instagram_story: { account: "@brand" } } }), /sites\.instagram_story\.account is the numeric Instagram user id/u);
  assert.throws(() => parseConfig({ ...base, sites: { facebook_story: { account: "brand" } } }), /sites\.facebook_story\.account is the numeric Page id/u);
  assert.throws(() => parseConfig({ ...base, sites: { instagram_story: {} } }), /sites\.instagram_story\.account is required \(the numeric account id\)/u);
  assert.throws(() => parseConfig({ server_url: "https://muster.example.com", sites: { facebook_story: { account: PAGE } } }), /meta is required/u);
});
