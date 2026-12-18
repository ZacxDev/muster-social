// Instagram and Facebook through Meta's Graph API: the adapter kind that needs
// no browser. A post is made in reversible steps first (the media are PUT to a
// media host the publisher fetches them from; Instagram builds unpublished
// containers, Facebook unpublished photos or an unpublished Reel video), then
// ONE irreversible call makes it public: Instagram's media_publish, Facebook's
// /feed, or Facebook's video_reels finish. That call goes through the poster's
// gate, which writes the journal's `open` record first.
//
// A REEL is a post whose single medium is an MP4 (isReel): on Instagram a
// REELS container (shared to the feed too), on Facebook a Page Reel
// (video_reels start, rupload of the hosted URL, finish). Images and a video
// never share a post, and a post carries at most one video.
//
// A STORY VENUE (instagram_story, facebook_story) publishes a draft's one
// medium as a story on the same account, with no feed post, through the same
// story calls meta.share_to_story uses (shareStory) — but behind the POST's
// gate: it is the draft's primary post. Its body is never sent (Meta's story
// calls take no text), so a story cannot be matched to its draft afterwards:
// an unknown story outcome is never adopted (findStory), only resolved by the
// owner.
//
// After that call only `posted` (read back) or `unknown` exist. An unknown
// outcome is settled later by adoption: the account's own posts since the
// start of the day are listed, and the one post whose text hashes to the
// approved body is taken as this draft's (findPost).
//
// The token is read from a file or an environment variable at each use, is
// sent only in the Authorization header (debug_token also needs it as
// input_token), and is cut out of every error text this module makes.

import { readFileSync, statSync } from "node:fs";
import { sha256Hex } from "../media.ts";
import type { MetaConfig, SecretRef } from "../config.ts";
import {
  isStoryVenue, refused,
  type AccountCheck, type ApiAdapter, type ApiMedia, type ApiPostContext, type ApiStoryContext, type FindResult, type OutboundTarget,
  type PostOutcome, type SiteLimits, type StoryOutcome, type TargetKind,
} from "./types.ts";

export type MetaVenue = "instagram" | "facebook";
export type MetaStoryVenue = "instagram_story" | "facebook_story";

/** The network (account, token scopes) a venue publishes on. */
export function networkOf(v: MetaVenue | MetaStoryVenue): MetaVenue {
  return v === "instagram" || v === "instagram_story" ? "instagram" : "facebook";
}

/** The scopes each venue's calls need (Meta's reference for each edge).
 * pages_read_engagement is required by Meta to create Instagram containers,
 * to post to a Page feed, and to list a Page's posts (the duplicate check and
 * adoption read them). pages_show_list is not: no call here lists the user's
 * Pages, so requiring it could only refuse a token that works. */
export const REQUIRED_SCOPES: Readonly<Record<MetaVenue, readonly string[]>> = Object.freeze({
  instagram: ["instagram_basic", "instagram_content_publish", "pages_read_engagement"],
  facebook: ["pages_manage_posts", "pages_read_engagement"],
});

/** At most this many media in one post (an Instagram carousel's children). */
export const MAX_CAROUSEL = 10;

/** A Reel's largest video. Meta takes more (Instagram 300 MB); this is muster's
 * own cap (plugins.MaxVideoBytes), kept in step with it. */
export const MAX_REEL_BYTES = 100 * 1024 * 1024;

/** Where Facebook's resumable uploads go (Meta's rupload host). */
export const DEFAULT_RUPLOAD_URL = "https://rupload.facebook.com";

/** A post whose single medium is a video is a Reel. */
export function isReel(media: readonly { contentType: string }[]): boolean {
  return media.length === 1 && media[0]?.contentType === "video/mp4";
}

// These rules are the plugin's own last word at send time. Their owner is
// muster's venue rules (internal/plugins/venue_rules.go), which refuse a draft
// when it is filed; keep the two in step, and change muster's first.
export const INSTAGRAM_LIMITS: SiteLimits = Object.freeze({
  maxLength: { post: 2200, reply: 0 },
  lengthRule: "code-points",
  mediaTypes: { post: ["image/jpeg", "video/mp4"], reply: [] },
  maxImages: { post: MAX_CAROUSEL, reply: 0 },
  maxVideos: { post: 1, reply: 0 }, // a Reel
  mixMedia: false,
  emptyBodyWithMedia: false, // as on Facebook: adoption matches by text, so the text must say something
  exactText: true,
  maxImageBytes: 8 * 1024 * 1024,
  maxVideoBytes: MAX_REEL_BYTES,
  minMedia: 1,
  maxHashtags: 30,
  imageAspect: { min: 4 / 5, max: 1.91 },
}) as SiteLimits;

/** A story venue: exactly one medium (an image, or an MP4 within a Reel's
 * cap), a body that is not published. Meta takes a story of any aspect ratio
 * (9:16 shows full screen); none is refused here. */
function storyLimits(imageTypes: readonly string[], maxImageBytes: number): SiteLimits {
  return Object.freeze({
    maxLength: { post: 100_000, reply: 0 }, // not published: muster's own body cap applies
    lengthRule: "code-points",
    mediaTypes: { post: [...imageTypes, "video/mp4"], reply: [] },
    maxImages: { post: 1, reply: 0 },
    maxVideos: { post: 1, reply: 0 },
    mixMedia: false,
    emptyBodyWithMedia: true,
    maxImageBytes,
    maxVideoBytes: MAX_REEL_BYTES,
    minMedia: 1,
    bodyNotPublished: true,
  }) as SiteLimits;
}

export const FACEBOOK_LIMITS: SiteLimits = Object.freeze({
  maxLength: { post: 63_206, reply: 0 },
  lengthRule: "code-points",
  mediaTypes: { post: ["image/jpeg", "image/png", "video/mp4"], reply: [] },
  maxImages: { post: MAX_CAROUSEL, reply: 0 },
  maxVideos: { post: 1, reply: 0 }, // a Page Reel
  mixMedia: false,
  emptyBodyWithMedia: false, // adoption matches by exact text: an empty caption cannot be told apart
  exactText: true,
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: MAX_REEL_BYTES,
}) as SiteLimits;

// Instagram's API takes a JPEG image (as for its posts); a Facebook photo story
// is made from an unpublished /photos photo, which takes a JPEG or a PNG.
export const INSTAGRAM_STORY_LIMITS: SiteLimits = storyLimits(["image/jpeg"], 8 * 1024 * 1024);
export const FACEBOOK_STORY_LIMITS: SiteLimits = storyLimits(["image/jpeg", "image/png"], 10 * 1024 * 1024);

export interface MetaTiming {
  requestTimeoutMs: number;
  /** Container status polling (Instagram). */
  pollStepMs: number;
  pollTimeoutMs: number;
  /** How many times an ERROR or EXPIRED container set is rebuilt. */
  rebuilds: number;
  /** After the irreversible call: read-back attempts and their spacing. */
  readbackTries: number;
  readbackStepMs: number;
  /** The read-back accepts posts at most this much older than the call. */
  sinceSlackMs: number;
  /** Listing pages read before a listing counts as incomplete. */
  maxPages: number;
  /** One medium's PUT and GET on the media host, and a Reel's rupload
   * (a video is up to MAX_REEL_BYTES). Default DEFAULT_MEDIA_TIMEOUT_MS. */
  mediaTimeoutMs?: number;
}

export const DEFAULT_MEDIA_TIMEOUT_MS = 300_000;

export const DEFAULT_META_TIMING: MetaTiming = Object.freeze({
  requestTimeoutMs: 30_000,
  pollStepMs: 5_000,
  pollTimeoutMs: 300_000,
  rebuilds: 2,
  readbackTries: 3,
  readbackStepMs: 3_000,
  sinceSlackMs: 120_000,
  maxPages: 10,
});

export interface MetaDeps {
  cfg: MetaConfig;
  fetch?: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timing?: MetaTiming;
  /** For tests; reads a file (owner-only) or an env var by default. */
  readSecret?: (ref: SecretRef) => string | null;
}

export class GraphError extends Error {
  readonly status: number;
  readonly code: number | null;
  /** The request may not have been seen, or Meta was busy: worth trying later. */
  readonly transient: boolean;
  constructor(message: string, status: number, code: number | null, transient: boolean) {
    super(message);
    this.status = status;
    this.code = code;
    this.transient = transient;
  }
}

/** Where a secret comes from, for messages (never its value). */
export function describeSecret(ref: SecretRef): string {
  return ref.file ? ref.file : `$${ref.env ?? "?"}`;
}

export function readSecretDefault(ref: SecretRef): string | null {
  if (ref.env) {
    const v = process.env[ref.env]?.trim();
    return v ? v : null;
  }
  if (!ref.file) return null;
  let mode: number;
  try {
    mode = statSync(ref.file).mode & 0o777;
  } catch {
    return null;
  }
  if (mode & 0o077) throw new Error(`${ref.file} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  const v = readFileSync(ref.file, "utf8").trim();
  return v ? v : null;
}

/** Start of the UTC day holding `ms`. */
export function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Graph timestamps: "2026-01-02T03:04:05+0000". NaN when unreadable. */
export function graphTime(s: unknown): number {
  if (typeof s !== "string") return Number.NaN;
  return Date.parse(s.replace(/([+-]\d\d)(\d\d)$/u, "$1:$2"));
}

type Json = Record<string, unknown>;

/** A small Graph API client: the pinned version, the token in the header,
 * form-encoded POSTs, and error texts with the token cut out. */
export class Graph {
  private readonly d: MetaDeps;
  private readonly fetchFn: typeof fetch;
  private readonly timing: MetaTiming;

  constructor(d: MetaDeps) {
    this.d = d;
    this.fetchFn = d.fetch ?? fetch;
    this.timing = d.timing ?? DEFAULT_META_TIMING;
  }

  /** The token, or null when there is none yet. */
  token(): string | null {
    return (this.d.readSecret ?? readSecretDefault)(this.d.cfg.token);
  }

  /** Remove any secret this module knows from a text. */
  redact(s: string): string {
    let out = s;
    for (const ref of [this.d.cfg.token, this.d.cfg.app_token, this.d.cfg.insights_token, this.d.cfg.media_host.auth]) {
      if (!ref) continue;
      let v: string | null = null;
      try {
        v = (this.d.readSecret ?? readSecretDefault)(ref);
      } catch {
        v = null;
      }
      if (v && v.length >= 4) out = out.split(v).join("[redacted]");
    }
    return out;
  }

  private url(path: string, params?: Record<string, string>): string {
    const u = new URL(`${this.d.cfg.graph_url}/${this.d.cfg.graph_version}${path}`);
    for (const [k, v] of Object.entries(params ?? {})) u.searchParams.set(k, v);
    return u.toString();
  }

  /** Facebook's rupload of a hosted file into an unpublished Reel video: the
   * token goes in the Authorization header ("OAuth <token>", Meta's form for
   * rupload), and only to the configured rupload host. */
  async rupload(videoId: string, fileUrl: string): Promise<void> {
    const token = this.token();
    if (!token) throw new GraphError(`no Graph API token in ${describeSecret(this.d.cfg.token)}`, 0, null, false);
    const base = (this.d.cfg.rupload_url ?? DEFAULT_RUPLOAD_URL).replace(/\/+$/u, "");
    const url = `${base}/video-upload/${this.d.cfg.graph_version}/${encodeURIComponent(videoId)}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, { method: "POST", headers: { Authorization: `OAuth ${token}`, file_url: fileUrl }, redirect: "error",
        signal: AbortSignal.timeout(this.timing.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS) });
    } catch (e) {
      throw new GraphError(this.redact(`rupload ${videoId}: ${e instanceof Error ? e.message : String(e)}`), 0, null, true);
    }
    const text = await res.text().catch(() => "");
    let json: { success?: unknown; error?: { message?: unknown; code?: unknown } } | null = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status >= 200 && res.status < 300 && json?.success === true) return;
    const code = typeof json?.error?.code === "number" ? json.error.code : null;
    const msg = typeof json?.error?.message === "string" ? json.error.message : `HTTP ${res.status}`;
    throw new GraphError(this.redact(`rupload ${videoId}: ${res.status} ${msg}`), res.status, code, res.status >= 500);
  }

  async call(method: "GET" | "POST", path: string, params: Record<string, string> = {}, bearer?: string): Promise<Json> {
    const token = bearer ?? this.token();
    if (!token) throw new GraphError(`no Graph API token in ${describeSecret(this.d.cfg.token)}`, 0, null, false);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    let url: string;
    let body: string | undefined;
    if (method === "GET") {
      url = this.url(path, params);
    } else {
      url = this.url(path);
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(params).toString();
    }
    let res: Response;
    try {
      res = await this.fetchFn(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(this.timing.requestTimeoutMs) });
    } catch (e) {
      throw new GraphError(this.redact(`${method} ${path}: ${e instanceof Error ? e.message : String(e)}`), 0, null, true);
    }
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status >= 200 && res.status < 300 && json && typeof json === "object") return json as Json;
    const err = (json as { error?: { message?: unknown; code?: unknown; is_transient?: unknown } } | null)?.error;
    const code = typeof err?.code === "number" ? err.code : null;
    const msg = typeof err?.message === "string" ? err.message : `HTTP ${res.status}`;
    // Meta's own transient codes (1, 2, 4, 17, 341) and 5xx.
    const transient = res.status >= 500 || err?.is_transient === true || (code !== null && [1, 2, 4, 17, 341].includes(code));
    throw new GraphError(this.redact(`${method} ${path}: ${res.status} ${msg}`), res.status, code, transient);
  }

  /** debug_token on our own token. It is inspected with the app token when
   * one is configured (Meta's documented caller of debug_token), else with
   * itself. The app token is used for nothing else. */
  async debugToken(): Promise<Json> {
    const token = this.token();
    if (!token) throw new GraphError(`no Graph API token in ${describeSecret(this.d.cfg.token)}`, 0, null, false);
    let inspector = token;
    if (this.d.cfg.app_token) {
      const app = (this.d.readSecret ?? readSecretDefault)(this.d.cfg.app_token);
      if (!app) throw new GraphError(`no app token in ${describeSecret(this.d.cfg.app_token)}`, 0, null, false);
      inspector = app;
    }
    return this.call("GET", "/debug_token", { input_token: token }, inspector);
  }

  /** PUT the bytes to the media host, then GET them back from the public URL
   * and require the approved hash: what the publisher fetches is what was
   * approved. Returns the public URL. */
  async hostMedia(m: ApiMedia): Promise<string> {
    const mh = this.d.cfg.media_host;
    const ext = m.contentType === "image/png" ? "png" : m.contentType === "video/mp4" ? "mp4" : "jpg";
    const fill = (t: string) => t.replaceAll("{sha256}", m.sha256).replaceAll("{ext}", ext);
    const headers: Record<string, string> = { "Content-Type": m.contentType };
    if (mh.auth) {
      const v = (this.d.readSecret ?? readSecretDefault)(mh.auth);
      if (!v) throw new Error(`no media host credential in ${describeSecret(mh.auth)}`);
      headers[mh.auth_header] = v;
    }
    const putUrl = fill(mh.put_url);
    const publicUrl = fill(mh.public_url);
    const timeout = Math.max(this.timing.requestTimeoutMs, this.timing.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
    try {
      const put = await this.fetchFn(putUrl, { method: "PUT", headers, body: m.bytes as unknown as BodyInit, redirect: "error", signal: AbortSignal.timeout(timeout) });
      await put.arrayBuffer().catch(() => undefined);
      if (put.status < 200 || put.status >= 300) throw new Error(`PUT ${m.ref}: the media host answered ${put.status}`);
      const got = await this.fetchFn(publicUrl, { signal: AbortSignal.timeout(timeout) });
      const bytes = new Uint8Array(await got.arrayBuffer());
      if (got.status !== 200) throw new Error(`GET ${m.ref}: the public URL answered ${got.status}`);
      const h = sha256Hex(bytes);
      if (h !== m.sha256) throw new Error(`${m.ref}: the public URL serves other bytes (sha256 ${h}, approved ${m.sha256})`);
    } catch (e) {
      throw new Error(this.redact(e instanceof Error ? e.message : String(e)));
    }
    return publicUrl;
  }

  /** List an edge newest first, following `after` cursors (never a URL the
   * server hands back), until an item older than `sinceMs` or the end. No
   * `since` is sent: with it the Graph API pages by time (`next` links, no
   * cursors), so the time filter is applied here instead. A `next` link with
   * no cursor to follow is an INCOMPLETE listing, never the end. */
  async listSince(path: string, fields: string, timeField: string, sinceMs: number): Promise<{ items: Json[]; complete: boolean }> {
    const items: Json[] = [];
    let after: string | null = null;
    for (let page = 0; page < this.timing.maxPages; page++) {
      const params: Record<string, string> = { fields, limit: "50" };
      if (after) params["after"] = after;
      const r = await this.call("GET", path, params);
      const data = Array.isArray(r["data"]) ? (r["data"] as Json[]) : null;
      if (!data) throw new GraphError(`GET ${path}: the answer has no data list`, 200, null, true);
      let older = false;
      for (const it of data) {
        const t = graphTime(it[timeField]);
        if (Number.isFinite(t) && t < sinceMs) {
          older = true;
          continue;
        }
        items.push(it); // an unreadable time stays in: it can only add a match
      }
      const next = (r["paging"] as { cursors?: { after?: unknown }; next?: unknown } | undefined);
      const cursor = typeof next?.cursors?.after === "string" ? next.cursors.after : null;
      if (older || !next?.next) return { items, complete: true };
      if (!cursor) return { items, complete: false }; // more exists, but no cursor to reach it
      after = cursor;
    }
    return { items, complete: false };
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function parsePostOnly(venue: MetaVenue | MetaStoryVenue) {
  return (t: OutboundTarget): { ok: true; kind: TargetKind; ref: string } | { ok: false; detail: string } => {
    if (t.kind === "post" && (t.ref ?? "") === "") return { ok: true, kind: "post", ref: "" };
    return { ok: false, detail: `${venue} takes new posts only (target kind "post" with an empty ref)` };
  };
}

/** One venue's account check: the token is valid, unexpired and holds every
 * scope the venue needs, and it reaches the configured account. */
async function checkAccount(g: Graph, venue: MetaVenue, account: string, now: number): Promise<AccountCheck> {
  let dbg: Json;
  try {
    dbg = await g.debugToken();
  } catch (e) {
    const transient = e instanceof GraphError && e.transient;
    return { ok: false, permanent: !transient, detail: `${venue}: the token check failed: ${errText(e)}` };
  }
  const data = (dbg["data"] ?? {}) as { is_valid?: unknown; scopes?: unknown; expires_at?: unknown; error?: { message?: unknown } };
  if (data.is_valid !== true) {
    const why = typeof data.error?.message === "string" ? `: ${g.redact(data.error.message)}` : "";
    return { ok: false, permanent: true, detail: `${venue}: the Graph API token is not valid${why}` };
  }
  if (typeof data.expires_at === "number" && data.expires_at > 0 && data.expires_at * 1000 <= now) {
    return { ok: false, permanent: true, detail: `${venue}: the Graph API token expired at ${new Date(data.expires_at * 1000).toISOString()}` };
  }
  const have = new Set(Array.isArray(data.scopes) ? data.scopes.map(String) : []);
  const missing = REQUIRED_SCOPES[venue].filter((s) => !have.has(s));
  if (missing.length) {
    return { ok: false, permanent: true, detail: `${venue}: the Graph API token lacks the scope${missing.length > 1 ? "s" : ""} ${missing.join(", ")}` };
  }
  try {
    const me = await g.call("GET", `/${account}`, { fields: venue === "instagram" ? "id,username" : "id,name" });
    if (String(me["id"] ?? "") !== account) {
      return { ok: false, permanent: true, detail: `${venue}: the token reaches account ${String(me["id"] ?? "?")}, not ${account}` };
    }
    const name = String(me[venue === "instagram" ? "username" : "name"] ?? "");
    return { ok: true, detail: `${venue}: account ${account}${name ? ` (${name})` : ""}` };
  } catch (e) {
    const transient = e instanceof GraphError && e.transient;
    return { ok: false, permanent: !transient, detail: `${venue}: the token cannot read account ${account}: ${errText(e)}` };
  }
}

/** The account's posts since `sinceMs` whose text hashes to `bodySha256`. */
async function findPost(g: Graph, venue: MetaVenue, account: string, bodySha256: string, sinceMs: number): Promise<FindResult> {
  const ig = venue === "instagram";
  let listing: { items: Json[]; complete: boolean };
  try {
    listing = ig
      ? await g.listSince(`/${account}/media`, "id,caption,timestamp,permalink", "timestamp", sinceMs)
      : await g.listSince(`/${account}/posts`, "id,message,created_time,permalink_url", "created_time", sinceMs);
  } catch (e) {
    return { state: "unsure", detail: `the ${venue} listing could not be read: ${errText(e)}` };
  }
  const textOf = (it: Json) => String(it[ig ? "caption" : "message"] ?? "");
  const hits = listing.items.filter((it) => sha256Hex(textOf(it)) === bodySha256);
  if (hits.length > 1) return { state: "unsure", detail: `${hits.length} ${venue} posts since ${new Date(sinceMs).toISOString()} have this exact text` };
  const hit = hits[0];
  if (hit) {
    const ref = String(hit[ig ? "permalink" : "permalink_url"] ?? "") || String(hit["id"] ?? "");
    const postId = String(hit["id"] ?? "");
    return { state: "found", ref, ...(postId ? { postId } : {}), detail: `${venue} post ${String(hit["id"] ?? "")} has this exact text` };
  }
  // A Facebook Reel's text is its video's description: look in the Page's
  // videos too. Best effort: a hit there counts (found, or two: unsure), but a
  // listing that cannot be read leaves the posts' answer as it was.
  if (!ig) {
    const v = await findPageVideo(g, account, bodySha256, sinceMs);
    if (v) return v;
  }
  if (!listing.complete) return { state: "unsure", detail: `the ${venue} listing since ${new Date(sinceMs).toISOString()} has more pages than were read` };
  return { state: "none", detail: `no ${venue} post since ${new Date(sinceMs).toISOString()} has this exact text` };
}

/** A Facebook Page video (a Reel) since `sinceMs` whose description hashes to
 * `bodySha256`; null when there is none or the listing cannot be read. */
async function findPageVideo(g: Graph, page: string, bodySha256: string, sinceMs: number): Promise<FindResult | null> {
  let listing: { items: Json[]; complete: boolean };
  try {
    listing = await g.listSince(`/${page}/videos`, "id,description,created_time,permalink_url,status", "created_time", sinceMs);
  } catch {
    return null;
  }
  const hits = listing.items.filter((it) => sha256Hex(String(it["description"] ?? "")) === bodySha256);
  if (hits.length >= 2) return { state: "unsure", detail: `${hits.length} facebook videos since ${new Date(sinceMs).toISOString()} have this exact text` };
  const hit = hits[0];
  if (!hit) return null;
  const id = String(hit["id"] ?? "");
  // A video with this text that Meta does not (yet) call published is not a post: never adopted.
  const pub = reelStatus(hit).publishing;
  if (pub !== "published" && pub !== "complete") return { state: "unsure", detail: `facebook video ${id} has this exact text but is not published (${pub || "no status"})` };
  return { state: "found", ref: facebookUrl(String(hit["permalink_url"] ?? "")) || id, ...(id ? { postId: id } : {}), detail: `facebook video ${id} has this exact text` };
}

/** Facebook answers a video's permalink_url as a path ("/reel/1"): make it a URL. */
export function facebookUrl(p: string): string {
  return p.startsWith("/") ? `https://www.facebook.com${p}` : p;
}

/** Read back after the irreversible call: by the id the call returned when
 * there is one, else (or when that read fails) by the text. */
async function readBack(g: Graph, d: MetaDeps, T: MetaTiming, venue: MetaVenue, ctx: ApiPostContext, id: string | null,
  gateAt: number, why: string): Promise<PostOutcome> {
  const ig = venue === "instagram";
  const errors: string[] = [];
  for (let i = 0; i < T.readbackTries; i++) {
    if (i > 0) await d.sleep(T.readbackStepMs);
    if (i > 0) await ctx.keepAlive();
    if (id) {
      try {
        // The id OUR call returned is our post, whatever text Meta shows for
        // it: posted. A text that differs is logged, never searched past.
        const p = await g.call("GET", `/${id}`, { fields: ig ? "id,caption,permalink" : "id,message,permalink_url" });
        const same = sha256Hex(String(p[ig ? "caption" : "message"] ?? "")) === ctx.bodySha256;
        if (!same) ctx.log(`${venue}: post ${id} reads back with a text other than the approved body`);
        return { phase: "clicked", state: "posted", ref: String(p[ig ? "permalink" : "permalink_url"] ?? "") || id, postId: id,
          detail: `${venue} post ${id} read back${same ? "" : " (its text differs from the approved body)"}` };
      } catch (e) {
        errors.push(errText(e));
      }
    }
    const f = await findPost(g, venue, ctx.account, ctx.bodySha256, gateAt - T.sinceSlackMs);
    if (f.state === "found") return { phase: "clicked", state: "posted", ref: f.ref, ...(f.postId ? { postId: f.postId } : {}), detail: `${why}; found by its text: ${f.detail}` };
    errors.push(f.detail);
  }
  return { phase: "clicked", state: "unknown", detail: `${why}; not read back${id ? ` (the call returned id ${id})` : ""}: ${errors.slice(-3).join("; ")}` };
}

/** The token, and on Instagram the publishing quota: every Meta post and
 * story-venue post runs these before anything is made. */
async function accountReady(g: Graph, d: MetaDeps, venue: MetaVenue, account: string): Promise<PostOutcome | null> {
  const acct = await checkAccount(g, venue, account, d.now());
  if (!acct.ok) return refused("token", acct.detail);
  if (venue === "instagram") {
    const lim = await publishingLimit(g, account);
    if (!lim.ok) return refused("publish_limit", lim.detail);
  }
  return null;
}

/** The checks every Meta post runs before anything is made: the token, then no
 * post with this exact text already today. */
async function preflight(g: Graph, d: MetaDeps, venue: MetaVenue, ctx: ApiPostContext): Promise<PostOutcome | null> {
  const ready = await accountReady(g, d, venue, ctx.account);
  if (ready) return ready;
  const since = startOfUtcDay(d.now());
  const dup = await findPost(g, venue, ctx.account, ctx.bodySha256, since);
  if (dup.state === "found") return refused("duplicate_present", `an identical ${venue} post is already up today (${dup.ref}); not posted twice`);
  if (dup.state === "unsure") return refused("page_not_loaded", `could not rule out an identical ${venue} post today: ${dup.detail}`);
  return null;
}

/** Instagram's rolling publishing quota (100 posts per 24 hours): refuse at
 * the limit, and when it cannot be read, rather than make a post Meta would
 * refuse after the gate (an unknown outcome). */
async function publishingLimit(g: Graph, account: string): Promise<{ ok: true } | { ok: false; detail: string }> {
  let r: Json;
  try {
    r = await g.call("GET", `/${account}/content_publishing_limit`, { fields: "quota_usage,config" });
  } catch (e) {
    return { ok: false, detail: `instagram: the publishing limit could not be read: ${errText(e)}` };
  }
  const row = (Array.isArray(r["data"]) ? r["data"][0] : undefined) as { quota_usage?: unknown; config?: { quota_total?: unknown; quota_duration?: unknown } } | undefined;
  const used = row?.quota_usage;
  if (typeof used !== "number") return { ok: false, detail: "instagram: the publishing limit answer has no quota_usage" };
  const total = typeof row?.config?.quota_total === "number" ? row.config.quota_total : 100;
  const hours = typeof row?.config?.quota_duration === "number" ? Math.round(row.config.quota_duration / 3600) : 24;
  if (used >= total) return { ok: false, detail: `instagram: the account used ${used} of its ${total} posts per ${hours} h; not posted` };
  return { ok: true };
}

async function hostAll(g: Graph, ctx: ApiPostContext): Promise<string[] | PostOutcome> {
  const urls: string[] = [];
  for (const m of ctx.media) {
    try {
      urls.push(await g.hostMedia(m));
    } catch (e) {
      return refused("media_host", errText(e));
    }
    await ctx.keepAlive();
  }
  return urls;
}

type Status = "FINISHED" | "IN_PROGRESS" | "ERROR" | "EXPIRED" | "PUBLISHED" | string;

/** Poll one container until it leaves IN_PROGRESS (or the poll times out). */
async function waitContainer(g: Graph, d: MetaDeps, T: MetaTiming, ctx: { keepAlive: () => Promise<void> }, id: string): Promise<{ status: Status; detail: string }> {
  const end = d.now() + T.pollTimeoutMs;
  for (;;) {
    const r = await g.call("GET", `/${id}`, { fields: "status_code,status" });
    const status = String(r["status_code"] ?? "");
    if (status !== "IN_PROGRESS" && status !== "") return { status, detail: String(r["status"] ?? status) };
    if (d.now() >= end) return { status: "TIMEOUT", detail: `container ${id} still in progress after ${T.pollTimeoutMs / 1000}s` };
    await ctx.keepAlive();
    await d.sleep(T.pollStepMs);
  }
}

/** Instagram: child containers (for a carousel), the post's container, each
 * FINISHED. A set with an ERROR or EXPIRED container is rebuilt from scratch.
 * Returns the container to publish. Nothing here is public. */
async function buildInstagram(g: Graph, d: MetaDeps, T: MetaTiming, ctx: ApiPostContext, urls: string[]): Promise<string | PostOutcome> {
  const ig = ctx.account;
  const reel = isReel(ctx.media);
  // The AI label goes on the container that is published (REELS, single IMAGE,
  // CAROUSEL) — never on a carousel child: Meta's IG User Media reference says
  // is_ai_generated is "Not available for carousel children".
  const ai: Record<string, string> = d.cfg.label_ai_generated ? { is_ai_generated: "true" } : {};
  let last = "";
  for (let attempt = 0; attempt <= T.rebuilds; attempt++) {
    if (attempt > 0) ctx.log(`instagram: rebuilding the containers (${last})`);
    try {
      let creation: string;
      if (reel) {
        // A Reel: one REELS container, shared to the feed as well as the Reels tab.
        const c = await g.call("POST", `/${ig}/media`, { media_type: "REELS", video_url: urls[0] as string, caption: ctx.body, share_to_feed: "true", ...ai });
        creation = String(c["id"] ?? "");
      } else if (urls.length === 1) {
        const c = await g.call("POST", `/${ig}/media`, { image_url: urls[0] as string, caption: ctx.body, ...ai });
        creation = String(c["id"] ?? "");
      } else {
        const children: string[] = [];
        for (const u of urls) {
          const c = await g.call("POST", `/${ig}/media`, { image_url: u, is_carousel_item: "true" });
          children.push(String(c["id"] ?? ""));
          await ctx.keepAlive();
        }
        let bad: string | null = null;
        for (const ch of children) {
          const s = await waitContainer(g, d, T, ctx, ch);
          if (s.status !== "FINISHED") {
            bad = `child container ${ch} is ${s.status}: ${s.detail}`;
            break;
          }
        }
        if (bad) {
          last = bad;
          continue;
        }
        const c = await g.call("POST", `/${ig}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: ctx.body, ...ai });
        creation = String(c["id"] ?? "");
      }
      if (!creation) {
        last = "the container answer has no id";
        continue;
      }
      // The container to publish must be FINISHED now, right before the gate.
      const s = await waitContainer(g, d, T, ctx, creation);
      if (s.status === "FINISHED") return creation;
      last = `container ${creation} is ${s.status}: ${s.detail}`;
    } catch (e) {
      last = errText(e);
    }
  }
  return refused("container_error", `instagram: no publishable container after ${T.rebuilds + 1} builds: ${last}`);
}

/** Facebook: one unpublished photo per medium (each retried on failure). */
async function buildFacebook(g: Graph, T: MetaTiming, ctx: ApiPostContext, urls: string[]): Promise<string[] | PostOutcome> {
  const ids: string[] = [];
  for (const u of urls) {
    let last = "";
    let id = "";
    for (let attempt = 0; attempt <= T.rebuilds && !id; attempt++) {
      try {
        const r = await g.call("POST", `/${ctx.account}/photos`, { url: u, published: "false" });
        id = String(r["id"] ?? "");
        if (!id) last = "the photo answer has no id";
      } catch (e) {
        last = errText(e);
      }
    }
    if (!id) return refused("container_error", `facebook: the unpublished photo could not be made: ${last}`);
    ids.push(id);
    await ctx.keepAlive();
  }
  return ids;
}

/** A Facebook Reel video's state, from GET /{video-id}?fields=status. */
function reelStatus(r: Json): { video: string; uploading: string; publishing: string; error: string } {
  const st = (r["status"] ?? {}) as Record<string, unknown>;
  const phase = (k: string) => (st[k] ?? {}) as { status?: unknown; publish_status?: unknown; errors?: unknown; error?: unknown };
  const errs = [phase("uploading_phase"), phase("processing_phase"), phase("publishing_phase")]
    .map((p) => p.errors ?? p.error).filter((e) => e !== undefined);
  return {
    video: String(st["video_status"] ?? ""),
    uploading: String(phase("uploading_phase").status ?? ""),
    publishing: String(phase("publishing_phase").publish_status ?? phase("publishing_phase").status ?? ""),
    error: errs.length ? JSON.stringify(errs).slice(0, 300) : "",
  };
}

/** Poll a Facebook video (a Reel's or a story's) until its upload is
 * complete: null, else why not (error, expired, or still uploading at the
 * poll timeout). */
async function waitUploaded(g: Graph, d: MetaDeps, T: MetaTiming, ctx: { keepAlive: () => Promise<void> }, id: string): Promise<string | null> {
  const end = d.now() + T.pollTimeoutMs;
  for (;;) {
    const s = reelStatus(await g.call("GET", `/${id}`, { fields: "status" }));
    if (s.video === "error" || s.video === "expired" || s.uploading === "error") {
      return `video ${id} is ${s.video || s.uploading}${s.error ? `: ${s.error}` : ""}`;
    }
    if (s.uploading === "complete") return null;
    if (d.now() >= end) return `video ${id} still uploading after ${T.pollTimeoutMs / 1000}s`;
    await ctx.keepAlive();
    await d.sleep(T.pollStepMs);
  }
}

/** Facebook: an unpublished Reel video (video_reels start, then rupload of
 * the hosted URL), polled until its upload is complete. A start, upload or
 * video that fails is made again from scratch (T.rebuilds times). Returns the
 * video id to finish. Nothing here is public. */
async function buildFacebookReel(g: Graph, d: MetaDeps, T: MetaTiming, ctx: ApiPostContext, url: string): Promise<string | PostOutcome> {
  let last = "";
  for (let tryNo = 0; tryNo <= T.rebuilds; tryNo++) {
    if (tryNo > 0) ctx.log(`facebook: starting the reel again (${last})`);
    try {
      const st = await g.call("POST", `/${ctx.account}/video_reels`, { upload_phase: "start" });
      const id = String(st["video_id"] ?? "");
      if (!id) {
        last = "the start answer has no video_id";
        continue;
      }
      await g.rupload(id, url);
      await ctx.keepAlive();
      const why = await waitUploaded(g, d, T, ctx, id);
      if (why === null) return id;
      last = why;
    } catch (e) {
      last = errText(e);
    }
  }
  return refused("container_error", `facebook: no reel video ready to publish after ${T.rebuilds + 1} tries: ${last}`);
}

/** After the finish call of a Facebook Reel: the video OUR start made is read
 * back by its id until Meta says it is published (posted), else unknown —
 * never failed, even when Meta reports an error after the call. */
async function readBackFacebookReel(g: Graph, d: MetaDeps, T: MetaTiming, ctx: ApiPostContext, id: string,
  gateAt: number, why: string): Promise<PostOutcome> {
  const end = d.now() + T.pollTimeoutMs;
  let lastSeen = "";
  for (let i = 0; ; i++) {
    if (i > 0) {
      await ctx.keepAlive();
      await d.sleep(T.pollStepMs);
    }
    try {
      const r = await g.call("GET", `/${id}`, { fields: "id,description,permalink_url,status" });
      const s = reelStatus(r);
      if (s.publishing === "published" || s.publishing === "complete") {
        const same = sha256Hex(String(r["description"] ?? "")) === ctx.bodySha256;
        if (same === false) ctx.log(`facebook: reel ${id} reads back with a text other than the approved body`);
        return { phase: "clicked", state: "posted", ref: facebookUrl(String(r["permalink_url"] ?? "")) || id, postId: id,
          detail: `facebook reel ${id} read back published${same ? "" : " (its text differs from the approved body)"}` };
      }
      lastSeen = `video ${id} is ${s.video || "?"}, publishing ${s.publishing || "?"}${s.error ? `: ${s.error}` : ""}`;
      if (s.video === "error") break; // after the call: unknown, never failed
    } catch (e) {
      lastSeen = errText(e);
    }
    if (d.now() >= end) break;
  }
  const f = await findPost(g, "facebook", ctx.account, ctx.bodySha256, gateAt - T.sinceSlackMs);
  if (f.state === "found") return { phase: "clicked", state: "posted", ref: f.ref, ...(f.postId ? { postId: f.postId } : {}), detail: `${why}; found by its text: ${f.detail}` };
  return { phase: "clicked", state: "unknown", detail: `${why}; reel ${id} not read back as published: ${lastSeen}; ${f.detail}` };
}

/** A story of a post that is already up, from that post's own hosted media
 * (no rebuilds: a story that cannot be made is reported, never retried).
 * Everything before the gate is reversible: an unpublished container, an
 * unpublished photo, an unfinished story video. The gate's call publishes it.
 *
 * Instagram: a STORIES container (image_url, or video_url for a Reel's video),
 * polled to FINISHED, then media_publish. Facebook: an unpublished photo, then
 * /photo_stories with its photo_id; or /video_stories start, the rupload of
 * the hosted URL, upload complete, then /video_stories finish. A story carries
 * no caption (Meta's story calls take none). */
async function shareStory(g: Graph, d: MetaDeps, T: MetaTiming, venue: MetaVenue, sc: ApiStoryContext): Promise<StoryOutcome> {
  const { account, source } = sc;
  let call: () => Promise<Json>;
  try {
    if (venue === "instagram") {
      const media: Record<string, string> = source.kind === "video" ? { video_url: source.url } : { image_url: source.url };
      const c = await g.call("POST", `/${account}/media`, { media_type: "STORIES", ...media });
      const id = String(c["id"] ?? "");
      if (!id) return { state: "failed", detail: "the story container answer has no id" };
      const s = await waitContainer(g, d, T, sc, id);
      if (s.status !== "FINISHED") return { state: "failed", detail: `story container ${id} is ${s.status}: ${s.detail}` };
      call = () => g.call("POST", `/${account}/media_publish`, { creation_id: id });
    } else if (source.kind === "image") {
      const r = await g.call("POST", `/${account}/photos`, { url: source.url, published: "false" });
      const photo = String(r["id"] ?? "");
      if (!photo) return { state: "failed", detail: "the story's unpublished photo answer has no id" };
      call = () => g.call("POST", `/${account}/photo_stories`, { photo_id: photo });
    } else {
      const st = await g.call("POST", `/${account}/video_stories`, { upload_phase: "start" });
      const video = String(st["video_id"] ?? "");
      if (!video) return { state: "failed", detail: "the story's video_stories start answer has no video_id" };
      await g.rupload(video, source.url);
      await sc.keepAlive();
      const why = await waitUploaded(g, d, T, sc, video);
      if (why !== null) return { state: "failed", detail: `the story's ${why}` };
      call = () => g.call("POST", `/${account}/video_stories`, { upload_phase: "finish", video_id: video });
    }
  } catch (e) {
    return { state: "failed", detail: errText(e) };
  }
  const r = await sc.submit(call); // the journal's story_open record is written inside, before the call
  if (!r.ok) return { state: "unknown", detail: `the story call failed or its answer was lost: ${errText(r.error)}` };
  // Instagram's media_publish answers {id}; Facebook's story calls {success, post_id}.
  const id = String(r.value["id"] ?? r.value["post_id"] ?? "");
  if (!id) return { state: "unknown", detail: "the story call answered without an id" };
  return { state: "posted", ref: id, detail: `story ${id}` };
}

/** A posted outcome of a post with media gets its story source when stories
 * are on: the post's first hosted image, or its video. Never on a story
 * venue: its post IS a story (no story of a story). */
function withStory(d: MetaDeps, venue: MetaVenue | MetaStoryVenue, out: PostOutcome, urls: string[], reel: boolean): PostOutcome {
  const url = urls[0];
  if (!d.cfg.share_to_story || isStoryVenue(venue) || out.phase !== "clicked" || out.state !== "posted" || !url) return out;
  return { ...out, story: { kind: reel ? "video" : "image", url } };
}

/** A story venue's draft: its one medium, hosted and hash-checked like a
 * post's, published as a story by shareStory THROUGH THE POST'S GATE (the
 * journal's `open` record, the lease check). The body is not read here: it is
 * never sent. Before the gate a failure refuses the draft (nothing was
 * published); after it only `posted` (the call answered with the story's id)
 * or `unknown` exist. */
async function postStory(g: Graph, d: MetaDeps, T: MetaTiming, venue: MetaStoryVenue, ctx: ApiPostContext): Promise<PostOutcome> {
  const net = networkOf(venue);
  if (ctx.media.length !== 1) {
    return refused("media_count", `${ctx.media.length} media; a ${venue} post is exactly one image or one video`);
  }
  const ready = await accountReady(g, d, net, ctx.account);
  if (ready) return ready;
  const urls = await hostAll(g, ctx);
  if (!Array.isArray(urls)) return urls;
  const kind = (ctx.media[0] as ApiMedia).contentType === "video/mp4" ? "video" : "image";
  const out = await shareStory(g, d, T, net, {
    account: ctx.account, source: { kind, url: urls[0] as string }, submit: ctx.submit, keepAlive: ctx.keepAlive, log: ctx.log,
  });
  if (out.state !== "posted") {
    if (out.state === "failed") return refused("container_error", `${venue}: ${out.detail}`);
    return { phase: "clicked", state: "unknown", detail: `${venue}: ${out.detail}; a story carries no text to match it by, so it is never adopted: resolve it by hand` };
  }
  return withStory(d, venue, { phase: "clicked", state: "posted", ref: out.ref, detail: `${net} story ${out.ref} (text not published)` }, urls, kind === "video");
}

/** A story cannot be found again: Meta's story calls take no text, so nothing
 * ties a listed story to a draft (GET /{ig-user}/stories lists the account's
 * live stories, but by Meta's own media URL, never ours). Never "found". */
function findStory(venue: MetaStoryVenue): FindResult {
  return { state: "unsure", detail: `a ${venue} post carries no text, so it cannot be matched to its draft; resolve it with \`muster-social resolve\`` };
}

export function makeMetaAdapter(venue: MetaVenue | MetaStoryVenue, deps: MetaDeps): ApiAdapter {
  const g = new Graph(deps);
  const T = deps.timing ?? DEFAULT_META_TIMING;
  if (venue === "instagram_story" || venue === "facebook_story") {
    const net = networkOf(venue);
    return {
      kind: "api",
      venue,
      limits: net === "instagram" ? INSTAGRAM_STORY_LIMITS : FACEBOOK_STORY_LIMITS,
      parseTarget: parsePostOnly(venue),
      checkAccount: (account) => checkAccount(g, net, account, deps.now()),
      findPost: async () => findStory(venue),
      // The same capability as a post venue's; withStory is the one place that
      // decides no story venue ever asks for it (no story of a story).
      shareStory: (sc) => shareStory(g, deps, T, net, sc),
      post: (ctx) => postStory(g, deps, T, venue, ctx),
    };
  }
  const ig = venue === "instagram";
  return {
    kind: "api",
    venue,
    limits: ig ? INSTAGRAM_LIMITS : FACEBOOK_LIMITS,
    parseTarget: parsePostOnly(venue),
    checkAccount: (account) => checkAccount(g, venue, account, deps.now()),
    findPost: (account, sha, since) => findPost(g, venue, account, sha, since),
    ...(deps.cfg.share_to_story ? { sharesStories: true } : {}),
    shareStory: (sc) => shareStory(g, deps, T, venue, sc),
    async post(ctx: ApiPostContext): Promise<PostOutcome> {
      if (ctx.media.length > MAX_CAROUSEL) return refused("media_count", `${ctx.media.length} media; a ${venue} post takes at most ${MAX_CAROUSEL}`);
      if (ig && ctx.media.length === 0) return refused("media_count", "an instagram post needs at least one image");
      const reel = isReel(ctx.media);
      if (!reel && ctx.media.some((x) => x.contentType.startsWith("video/"))) {
        return refused("media_count", `a ${venue} reel is one video alone: not ${ctx.media.length} media with a video among them`);
      }
      const pre = await preflight(g, deps, venue, ctx);
      if (pre) return pre;
      const urls = await hostAll(g, ctx);
      if (!Array.isArray(urls)) return urls;

      if (!ig && reel) {
        const video = await buildFacebookReel(g, deps, T, ctx, urls[0] as string);
        if (typeof video !== "string") return video;
        const params: Record<string, string> = { upload_phase: "finish", video_id: video, video_state: "PUBLISHED", description: ctx.body };
        if (deps.cfg.label_ai_generated) params["is_ai_generated"] = "true";
        const gateAt = deps.now();
        const r = await ctx.submit(() => g.call("POST", `/${ctx.account}/video_reels`, params));
        // Our start made this video: read it back by its id either way.
        return withStory(deps, venue, await readBackFacebookReel(g, deps, T, ctx, video, gateAt,
          r.ok ? "video_reels finish answered" : `video_reels finish failed or its answer was lost (${errText(r.error)})`), urls, reel);
      }

      let call: () => Promise<Json>;
      if (ig) {
        const creation = await buildInstagram(g, deps, T, ctx, urls);
        if (typeof creation !== "string") return creation;
        call = () => g.call("POST", `/${ctx.account}/media_publish`, { creation_id: creation });
      } else {
        const photos = await buildFacebook(g, T, ctx, urls);
        if (!Array.isArray(photos)) return photos;
        const params: Record<string, string> = { message: ctx.body };
        if (photos.length) params["attached_media"] = JSON.stringify(photos.map((id) => ({ media_fbid: id })));
        call = () => g.call("POST", `/${ctx.account}/feed`, params);
      }

      const gateAt = deps.now();
      const r = await ctx.submit(call); // the journal's open record is written inside, before the call
      if (r.ok) {
        const id = String(r.value["id"] ?? "") || null;
        return withStory(deps, venue, await readBack(g, deps, T, venue, ctx, id, gateAt, `${ig ? "media_publish" : "/feed"} answered`), urls, reel);
      }
      return withStory(deps, venue, await readBack(g, deps, T, venue, ctx, null, gateAt, `${ig ? "media_publish" : "/feed"} failed or its answer was lost (${errText(r.error)})`), urls, reel);
    },
  };
}
