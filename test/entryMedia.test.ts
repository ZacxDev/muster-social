// A draft filed for a content entry: its media are read from muster (GET
// /plugin/v1/content-entries/{id}/media/{n}) and checked against the SHA-256
// muster names, never looked up under media_root. Any other draft's refs still
// resolve under media_root.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Checker } from "../src/checker.ts";
import { Poster, type DriverSession } from "../src/poster.ts";
import { Journal } from "../src/journal.ts";
import { MAX_CONTENT_MEDIUM_BYTES, MusterClient, MusterError, type AwaitingCheck, type Claim } from "../src/muster/client.ts";
import { makeXAdapter } from "../src/sites/x.ts";
import { sha256Hex } from "../src/media.ts";
import { FakeMuster, TOKEN } from "./helpers/fakeMuster.ts";
import { FakeDriver, FakeX } from "./helpers/fakeBrowser.ts";
import { FAST, jpegBytes, pngBytes, putMedia, site, tmp } from "./helpers/env.ts";

const ME = "example_me";
let m: FakeMuster;
let dir: { dir: string; done: () => void };
beforeEach(async () => {
  m = new FakeMuster();
  await m.start();
  dir = tmp("entry-media-");
});
afterEach(async () => {
  await m.stop();
  dir.done();
});

const client = () => new MusterClient({ baseUrl: m.url, token: TOKEN, sleep: async () => undefined, attempts: 2 });

function checker() {
  const c = client();
  return new Checker({
    client: c, contentMedia: c,
    adapters: { x: makeXAdapter(FAST) }, sites: { x: site(ME) },
    mediaRoot: join(dir.dir, "media"), checkSession: false,
    openDriver: async (): Promise<DriverSession> => { throw new Error("no browser in these tests"); },
    now: () => 0, log: () => undefined,
  });
}

// muster's wire form of the entry a draft was filed for, in the check listing
// and the claim alike: {"id": N, "key": "..."} (muster internal/plugins/drafts.go
// OutboundFields.ContentEntry / ContentEntryRef; asserted on the wire by
// internal/api/content_sets_round1_pg_test.go:363,
// `"content_entry":{"id":` + id + `,"key":"d-001"}`).
const entry = (id: number, key: string) => JSON.parse(`{"id":${id},"key":${JSON.stringify(key)}}`) as { id: number; key: string };

const awaiting = (id: number, o: Partial<AwaitingCheck> = {}): AwaitingCheck => ({
  draft_id: id, kind: "outbound", message_external_id: "", body: "a scheduled post", created_at: "2026-01-01T00:00:00Z",
  venue: "x", target: { kind: "post", ref: "" }, media: [], ...o,
});

test("check: an entry's media are read from muster, hash-checked, then uploaded; media_root is not read", async () => {
  m.contentMedia.set("41/1", { bytes: pngBytes(1), contentType: "image/png" });
  m.contentMedia.set("41/2", { bytes: jpegBytes(2), contentType: "image/jpeg" });
  // a same-named local file with OTHER bytes must not be used
  putMedia(join(dir.dir, "media"), "d-001.x/1", "png", pngBytes(9));
  m.awaiting.push(awaiting(1, { content_entry: entry(41, "d-001.x"), media: [{ ref: "d-001.x/1", uploaded: false }, { ref: "d-001.x/2", uploaded: false }] }));
  const vs = await checker().runOnce();
  assert.deepEqual(vs, [{ draftId: 1, verdict: "sendable" }]);
  assert.deepEqual(m.contentMediaCalls, ["41/1", "41/2"]);
  assert.equal(m.media.get("1:d-001.x/1")?.sha256, sha256Hex(pngBytes(1)));
  assert.equal(m.media.get("1:d-001.x/2")?.contentType, "image/jpeg");
});

test("check: bytes that do not hash to muster's SHA-256 are refused, and nothing is uploaded", async () => {
  m.contentMedia.set("42/1", { bytes: pngBytes(1), contentType: "image/png", sha256: sha256Hex(pngBytes(2)) });
  m.awaiting.push(awaiting(2, { content_entry: entry(42, "d-002.x"), media: [{ ref: "d-002.x/1", uploaded: false }] }));
  await checker().runOnce();
  assert.equal(m.verdicts.get(2)?.sendable, false);
  assert.match(m.verdicts.get(2)?.detail ?? "", /the bytes muster sent hash to [0-9a-f]{64}, not the entry's/u);
  assert.equal(m.mediaCalls.length, 0);
});

test("check: bytes that are not the type muster names are refused, nothing uploaded", async () => {
  m.contentMedia.set("43/1", { bytes: jpegBytes(1), contentType: "image/png" });
  m.awaiting.push(awaiting(3, { content_entry: entry(43, "d-003.x"), media: [{ ref: "d-003.x/1", uploaded: false }] }));
  await checker().runOnce();
  assert.match(m.verdicts.get(3)?.detail ?? "", /the bytes are image\/jpeg, not image\/png/u);
  assert.equal(m.mediaCalls.length, 0);
});

test("check: a 404 (no such medium, or a muster without the route) is refused, nothing uploaded", async () => {
  m.awaiting.push(awaiting(4, { content_entry: entry(44, "d-004.x"), media: [{ ref: "d-004.x/1", uploaded: false }] }));
  await checker().runOnce();
  assert.equal(m.verdicts.get(4)?.sendable, false);
  assert.match(m.verdicts.get(4)?.detail ?? "", /muster has no medium 1 of content entry 44/u);
  m.contentMediaRoute = false;
  m.awaiting.push(awaiting(5, { content_entry: entry(45, "d-005.x"), media: [{ ref: "d-005.x/1", uploaded: false }] }));
  await checker().runOnce();
  assert.equal(m.verdicts.get(5)?.sendable, false);
  assert.match(m.verdicts.get(5)?.detail ?? "", /too old for content sets/u);
  assert.equal(m.mediaCalls.length, 0);
});

test("check: a 409 (set not approved, entry vetoed) is refused with muster's reason", async () => {
  m.contentMediaStatus = 409;
  m.awaiting.push(awaiting(6, { content_entry: entry(46, "d-006.x"), media: [{ ref: "d-006.x/1", uploaded: false }] }));
  await checker().runOnce();
  assert.equal(m.verdicts.get(6)?.sendable, false);
  assert.match(m.verdicts.get(6)?.detail ?? "", /muster refused content entry 46's medium 1: .*409/u);
  assert.equal(m.mediaCalls.length, 0);
});

test("check: a 5xx from the route defers the verdict (no refusal, no upload)", async () => {
  m.contentMediaStatus = 503;
  m.awaiting.push(awaiting(7, { content_entry: entry(47, "d-007.x"), media: [{ ref: "d-007.x/1", uploaded: false }] }));
  const vs = await checker().runOnce();
  assert.equal(vs[0]?.verdict, "deferred");
  assert.equal(m.verdicts.has(7), false);
  assert.equal(m.mediaCalls.length, 0);
});

test("check: refs that are not the entry's own, in order, are refused before muster is asked", async () => {
  m.contentMedia.set("48/1", { bytes: pngBytes(1), contentType: "image/png" });
  m.contentMedia.set("48/2", { bytes: pngBytes(2), contentType: "image/png" });
  m.awaiting.push(awaiting(8, { content_entry: entry(48, "d-008.x"), media: [{ ref: "d-008.x/2", uploaded: false }, { ref: "d-008.x/1", uploaded: false }] }));
  m.awaiting.push(awaiting(9, { content_entry: entry(48, "d-008.x"), media: [{ ref: "d-008.x/1", uploaded: false }, { ref: "other/2", uploaded: false }] }));
  await checker().runOnce();
  assert.match(m.verdicts.get(8)?.detail ?? "", /is not the entry's medium 1/u);
  assert.match(m.verdicts.get(9)?.detail ?? "", /"other\/2" is not the entry's medium 2/u);
  assert.deepEqual(m.contentMediaCalls, []);
});

test("check: refs under another key than the entry's are refused before muster is asked", async () => {
  m.contentMedia.set("49/1", { bytes: pngBytes(1), contentType: "image/png" });
  m.awaiting.push(awaiting(11, { content_entry: entry(49, "d-009.x"), media: [{ ref: "d-999.x/1", uploaded: false }] }));
  await checker().runOnce();
  assert.equal(m.verdicts.get(11)?.sendable, false);
  assert.match(m.verdicts.get(11)?.detail ?? "", /"d-999\.x\/1" is not the entry's medium 1 \(d-009\.x\/1\)/u);
  assert.deepEqual(m.contentMediaCalls, []);
});

test("check: a draft that names no content entry still reads media_root (and never the route)", async () => {
  putMedia(join(dir.dir, "media"), "launch/hero", "png", pngBytes(3));
  m.awaiting.push(awaiting(10, { media: [{ ref: "launch/hero", uploaded: false }] }));
  const vs = await checker().runOnce();
  assert.deepEqual(vs, [{ draftId: 10, verdict: "sendable" }]);
  assert.equal(m.media.get("10:launch/hero")?.sha256, sha256Hex(pngBytes(3)));
  assert.deepEqual(m.contentMediaCalls, []);
});

// --- the claim -----------------------------------------------------------------

function poster() {
  const clock = { t: Date.UTC(2026, 0, 2) };
  const fx = new FakeX({ account: ME, clock: () => clock.t });
  const adapter = makeXAdapter(FAST);
  const drivers: FakeDriver[] = [];
  const c = client();
  const p = new Poster({
    client: c, contentMedia: c,
    journal: new Journal(join(dir.dir, "state", "journal.jsonl")),
    adapters: { x: adapter }, sites: { x: site(ME) },
    mediaRoot: join(dir.dir, "media"), stateDir: join(dir.dir, "state"),
    openDriver: async (): Promise<DriverSession> => {
      const d = new FakeDriver(fx, adapter.submitSelectors, clock.t);
      const origSleep = d.sleep.bind(d);
      d.sleep = async (ms: number) => {
        await origSleep(ms);
        clock.t = d.t;
      };
      drivers.push(d);
      return { driver: d, close: async () => undefined };
    },
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    log: () => undefined,
  });
  return { p, fx, drivers };
}

function claim(id: number, o: Partial<Claim>): Claim {
  const body = "a scheduled post";
  m.claimed.add(id);
  return {
    draft_id: id, kind: "outbound", message_external_id: "", body, body_sha256: sha256Hex(body), approved_at: "2026-01-01T00:00:00Z",
    venue: "x", target: { kind: "post", ref: "" }, media: [], ...o,
  };
}

test("claim: an entry's approved media are read from muster and posted", async () => {
  m.contentMedia.set("51/1", { bytes: pngBytes(5), contentType: "image/png" });
  const w = poster();
  const out = await w.p.handle(claim(11, { content_entry: entry(51, "d-011.x"), media: [{ ref: "d-011.x/1", sha256: sha256Hex(pngBytes(5)), content_type: "image/png", size: 20 }] }));
  assert.equal(out.action, "posted");
  assert.equal(w.fx.posts.at(-1)?.media, 1);
  assert.deepEqual(m.contentMediaCalls, ["51/1"]);
});

test("claim: muster's bytes that fail their hash post nothing", async () => {
  m.contentMedia.set("52/1", { bytes: pngBytes(5), contentType: "image/png", sha256: sha256Hex(pngBytes(6)) });
  const w = poster();
  const out = await w.p.handle(claim(12, { content_entry: entry(52, "d-012.x"), media: [{ ref: "d-012.x/1", sha256: sha256Hex(pngBytes(6)), content_type: "image/png", size: 20 }] }));
  assert.equal(out.action === "refused" && out.code, "media_missing");
  assert.equal(w.drivers.length, 0, "no browser was opened");
  assert.equal(m.results.get(12)?.ok, false);
});

test("claim: bytes that are not the APPROVED ones (muster's hash self-consistent, the claim's differs) post nothing", async () => {
  m.contentMedia.set("53/1", { bytes: pngBytes(5), contentType: "image/png" });
  const w = poster();
  const out = await w.p.handle(claim(13, { content_entry: entry(53, "d-013.x"), media: [{ ref: "d-013.x/1", sha256: sha256Hex(pngBytes(7)), content_type: "image/png", size: 20 }] }));
  assert.equal(out.action === "refused" && out.code, "media_changed");
  assert.equal(w.drivers.length, 0);
});

test("claim: a 5xx from the route posts nothing, under its own code (media_unavailable)", async () => {
  m.contentMediaStatus = 503;
  const w = poster();
  const out = await w.p.handle(claim(14, { content_entry: entry(54, "d-014.x"), media: [{ ref: "d-014.x/1", sha256: sha256Hex(pngBytes(5)), content_type: "image/png", size: 20 }] }));
  assert.equal(out.action === "refused" && out.code, "media_unavailable");
  assert.equal(w.drivers.length, 0);
  assert.equal(m.results.get(14)?.ok, false);
});

test("client: a medium over the cap is refused while it streams, with no Content-Length to go by", async () => {
  let sent = 0;
  const chunk = new Uint8Array(1 << 20);
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (sent > 4 * MAX_CONTENT_MEDIUM_BYTES) {
        ctl.close();
        return;
      }
      sent += chunk.length;
      ctl.enqueue(chunk);
    },
  });
  const fetchFn = (async () => new Response(stream, { status: 200, headers: { "Content-Type": "image/png", "X-Content-SHA256": "0".repeat(64) } })) as typeof fetch;
  const c = new MusterClient({ baseUrl: "http://127.0.0.1:1", token: TOKEN, fetch: fetchFn, sleep: async () => undefined, attempts: 1 });
  await assert.rejects(c.contentMedia(1, 1), (e: unknown) => e instanceof MusterError && e.kind === "too_large");
  assert.ok(sent <= MAX_CONTENT_MEDIUM_BYTES + 4 * chunk.length, `read ${sent} bytes: it stopped near the cap`);
});
