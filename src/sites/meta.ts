// Instagram and Facebook through Meta's Graph API: the adapter kind that needs
// no browser. A post is made in reversible steps first (the media are PUT to a
// media host the publisher fetches them from; Instagram builds unpublished
// containers, Facebook unpublished photos), then ONE irreversible call makes it
// public: Instagram's media_publish, or Facebook's /feed. That call goes
// through the poster's gate, which writes the journal's `open` record first.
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
  refused,
  type AccountCheck, type ApiAdapter, type ApiMedia, type ApiPostContext, type FindResult, type OutboundTarget,
  type PostOutcome, type SiteLimits, type TargetKind,
} from "./types.ts";

export type MetaVenue = "instagram" | "facebook";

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

// These rules are the plugin's own last word at send time. Their owner is
// muster's venue rules (internal/plugins/venue_rules.go), which refuse a draft
// when it is filed; keep the two in step, and change muster's first.
export const INSTAGRAM_LIMITS: SiteLimits = Object.freeze({
  maxLength: { post: 2200, reply: 0 },
  lengthRule: "code-points",
  mediaTypes: { post: ["image/jpeg"], reply: [] },
  maxImages: { post: MAX_CAROUSEL, reply: 0 },
  maxVideos: { post: 0, reply: 0 },
  mixMedia: false,
  emptyBodyWithMedia: false, // as on Facebook: adoption matches by text, so the text must say something
  exactText: true,
  maxImageBytes: 8 * 1024 * 1024,
  maxVideoBytes: 0,
  minMedia: 1,
  maxHashtags: 30,
  imageAspect: { min: 4 / 5, max: 1.91 },
}) as SiteLimits;

export const FACEBOOK_LIMITS: SiteLimits = Object.freeze({
  maxLength: { post: 63_206, reply: 0 },
  lengthRule: "code-points",
  mediaTypes: { post: ["image/jpeg", "image/png"], reply: [] },
  maxImages: { post: MAX_CAROUSEL, reply: 0 },
  maxVideos: { post: 0, reply: 0 },
  mixMedia: false,
  emptyBodyWithMedia: false, // adoption matches by exact text: an empty caption cannot be told apart
  exactText: true,
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: 0,
}) as SiteLimits;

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
}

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
    for (const ref of [this.d.cfg.token, this.d.cfg.app_token, this.d.cfg.media_host.auth]) {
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
    const ext = m.contentType === "image/png" ? "png" : "jpg";
    const fill = (t: string) => t.replaceAll("{sha256}", m.sha256).replaceAll("{ext}", ext);
    const headers: Record<string, string> = { "Content-Type": m.contentType };
    if (mh.auth) {
      const v = (this.d.readSecret ?? readSecretDefault)(mh.auth);
      if (!v) throw new Error(`no media host credential in ${describeSecret(mh.auth)}`);
      headers[mh.auth_header] = v;
    }
    const putUrl = fill(mh.put_url);
    const publicUrl = fill(mh.public_url);
    try {
      const put = await this.fetchFn(putUrl, { method: "PUT", headers, body: m.bytes as unknown as BodyInit, redirect: "error", signal: AbortSignal.timeout(this.timing.requestTimeoutMs) });
      await put.arrayBuffer().catch(() => undefined);
      if (put.status < 200 || put.status >= 300) throw new Error(`PUT ${m.ref}: the media host answered ${put.status}`);
      const got = await this.fetchFn(publicUrl, { signal: AbortSignal.timeout(this.timing.requestTimeoutMs) });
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

function parsePostOnly(venue: MetaVenue) {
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
    return { state: "found", ref, detail: `${venue} post ${String(hit["id"] ?? "")} has this exact text` };
  }
  if (!listing.complete) return { state: "unsure", detail: `the ${venue} listing since ${new Date(sinceMs).toISOString()} has more pages than were read` };
  return { state: "none", detail: `no ${venue} post since ${new Date(sinceMs).toISOString()} has this exact text` };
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
        return { phase: "clicked", state: "posted", ref: String(p[ig ? "permalink" : "permalink_url"] ?? "") || id,
          detail: `${venue} post ${id} read back${same ? "" : " (its text differs from the approved body)"}` };
      } catch (e) {
        errors.push(errText(e));
      }
    }
    const f = await findPost(g, venue, ctx.account, ctx.bodySha256, gateAt - T.sinceSlackMs);
    if (f.state === "found") return { phase: "clicked", state: "posted", ref: f.ref, detail: `${why}; found by its text: ${f.detail}` };
    errors.push(f.detail);
  }
  return { phase: "clicked", state: "unknown", detail: `${why}; not read back${id ? ` (the call returned id ${id})` : ""}: ${errors.slice(-3).join("; ")}` };
}

/** The checks every Meta post runs before anything is made: the token, then no
 * post with this exact text already today. */
async function preflight(g: Graph, d: MetaDeps, venue: MetaVenue, ctx: ApiPostContext): Promise<PostOutcome | null> {
  const acct = await checkAccount(g, venue, ctx.account, d.now());
  if (!acct.ok) return refused("token", acct.detail);
  if (venue === "instagram") {
    const lim = await publishingLimit(g, ctx.account);
    if (!lim.ok) return refused("publish_limit", lim.detail);
  }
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
async function waitContainer(g: Graph, d: MetaDeps, T: MetaTiming, ctx: ApiPostContext, id: string): Promise<{ status: Status; detail: string }> {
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
  let last = "";
  for (let attempt = 0; attempt <= T.rebuilds; attempt++) {
    if (attempt > 0) ctx.log(`instagram: rebuilding the containers (${last})`);
    try {
      let creation: string;
      if (urls.length === 1) {
        const c = await g.call("POST", `/${ig}/media`, { image_url: urls[0] as string, caption: ctx.body });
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
        const c = await g.call("POST", `/${ig}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: ctx.body });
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

export function makeMetaAdapter(venue: MetaVenue, deps: MetaDeps): ApiAdapter {
  const g = new Graph(deps);
  const T = deps.timing ?? DEFAULT_META_TIMING;
  const ig = venue === "instagram";
  return {
    kind: "api",
    venue,
    limits: ig ? INSTAGRAM_LIMITS : FACEBOOK_LIMITS,
    parseTarget: parsePostOnly(venue),
    checkAccount: (account) => checkAccount(g, venue, account, deps.now()),
    findPost: (account, sha, since) => findPost(g, venue, account, sha, since),
    async post(ctx: ApiPostContext): Promise<PostOutcome> {
      if (ctx.media.length > MAX_CAROUSEL) return refused("media_count", `${ctx.media.length} media; a ${venue} post takes at most ${MAX_CAROUSEL}`);
      if (ig && ctx.media.length === 0) return refused("media_count", "an instagram post needs at least one image");
      const pre = await preflight(g, deps, venue, ctx);
      if (pre) return pre;
      const urls = await hostAll(g, ctx);
      if (!Array.isArray(urls)) return urls;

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
        return readBack(g, deps, T, venue, ctx, id, gateAt, `${ig ? "media_publish" : "/feed"} answered`);
      }
      return readBack(g, deps, T, venue, ctx, null, gateAt, `${ig ? "media_publish" : "/feed"} failed or its answer was lost (${errText(r.error)})`);
    },
  };
}
