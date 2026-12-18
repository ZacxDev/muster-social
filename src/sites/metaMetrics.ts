// Post metrics from Meta's Graph API: the engagement counters of a post this
// plugin sent to Instagram or Facebook, read when muster asks (its post-metric
// reads: +24h, +72h, +7d after the send).
//
// The rule every branch keeps: a counter is sent only when Meta returned it.
// A metric missing from Meta's answer is OMITTED, never 0; a post that cannot
// be found is `unavailable` with no counters, never zeros. A failure that may
// pass (5xx, rate limits, the network, a token Meta refuses) is not answered
// at all: the read's lease lapses and muster hands it out again (it gives up
// on its own a day after the read was due).
//
// Two token modes. With meta.insights_token (a read-only token with
// read_insights) the reader calls the insights edges (source graph_insights).
// Without it, it reads only the fields the poster's own token can read: an
// Instagram post's like_count and comments_count, a Facebook post's comments
// and shares (source graph_fields).
//
// post_ref is the draft's external ref as the poster stored it: Instagram's
// permalink (https://www.instagram.com/p/<code>/ or /reel/<code>/), resolved
// to a media id by listing the account's media (the map is cached in the
// state dir); a Facebook post URL (https://www.facebook.com/<page>/posts/<id>)
// or Reel URL (https://www.facebook.com/reel/<video>); or a bare id when the
// poster got no permalink back.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Counters, CounterKey, PostMetricRead } from "../muster/client.ts";
import { Graph, GraphError, readSecretDefault, type MetaDeps } from "./meta.ts";

type Json = Record<string, unknown>;

/** What to do with one read: answer it, or leave it for the lease to lapse. */
export type MetricOutcome =
  | { action: "answer"; status: "measured"; counters: Counters; source: MetricSource; observedAt: string; detail?: string }
  | { action: "answer"; status: "unavailable"; detail: string; source?: MetricSource }
  | { action: "retry"; detail: string };

export type MetricSource = "graph_insights" | "graph_fields";

/** Instagram media insights, as Meta's IG Media Insights reference names
 * them (impressions and plays are deprecated and not asked for). Meta answers
 * an error, not a partial list, for a metric a media type does not support:
 * every one here is listed for feed posts, carousels and Reels. */
export const IG_INSIGHTS_METRICS = "reach,views,likes,comments,saved,shares,total_interactions";
const IG_MAP: Readonly<Record<string, CounterKey>> = {
  reach: "reach", views: "views", likes: "likes", comments: "comments", saved: "saves", shares: "shares", total_interactions: "interactions",
};

/** Facebook Page post insights (Page Insights reference, all period lifetime). */
export const FB_INSIGHTS_METRICS = "post_media_view,post_total_media_view_unique,post_reactions_like_total";
const FB_MAP: Readonly<Record<string, CounterKey>> = {
  post_media_view: "views", post_total_media_view_unique: "reach", post_reactions_like_total: "likes",
};

/** Facebook Reel video insights (Video Insights reference, "Reels metrics",
 * period lifetime). Only the two whose value is documented as a count are
 * read; the likes and social-action metrics answer an object whose shape the
 * reference does not give, so they are not guessed at. */
export const FB_REEL_METRICS = "post_impressions_unique,fb_reels_total_plays";
const FB_REEL_MAP: Readonly<Record<string, CounterKey>> = {
  post_impressions_unique: "reach", fb_reels_total_plays: "views",
};

/** How far before muster's sent_at the media listing looks (clock skew, and a
 * send recorded after a slow read-back). */
const LISTING_SLACK_MS = 6 * 3600_000;
/** The id cache keeps at most this many refs. */
const CACHE_MAX = 5000;

export interface MetricsDeps extends MetaDeps {
  /** The numeric account per network (the sites' configured accounts). */
  accounts: { instagram?: string; facebook?: string };
  /** Where the permalink -> id cache lives. */
  stateDir: string;
}

/** The read is answered with no counters: the post's fault, not a passing one. */
class Unavailable extends Error {}

type ErrClass = "transient" | "auth" | "not_found" | "refused";

/** Meta's rate-limit codes (4 app, 17 user, 32 page, 613 custom) and its
 * transient ones are retried; 190/102 is a token Meta refuses (fix the token,
 * not the read); 100/803 or a 404 is an object that does not exist (or a
 * parameter Meta refuses on it). */
export function classify(e: unknown): ErrClass {
  if (!(e instanceof GraphError)) return "transient";
  if (e.transient || e.status >= 500 || [4, 17, 32, 613].includes(e.code ?? -1)) return "transient";
  if (e.status === 0) return "auth"; // no token to send: nothing a read can fix
  if (e.code === 190 || e.code === 102) return "auth";
  if (e.code === 100 || e.code === 803 || e.status === 404) return "not_found";
  return "refused";
}

/** One metric's value from an insights answer: the `lifetime` entry wins over
 * any other period (Meta can answer a metric twice, lifetime then a `day`
 * series that starts at 0). A value that is not a non-negative integer is null. */
export function insightValues(r: Json, map: Readonly<Record<string, CounterKey>>): Counters {
  const data = Array.isArray(r["data"]) ? (r["data"] as Json[]) : [];
  const out: Counters = {};
  const fromLifetime = new Set<CounterKey>();
  for (const row of data) {
    const key = map[String(row["name"] ?? "")];
    if (!key) continue;
    const lifetime = row["period"] === "lifetime";
    if (!lifetime && (fromLifetime.has(key) || out[key] !== undefined)) continue;
    const v = insightValue(row);
    if (v === null) continue;
    out[key] = v;
    if (lifetime) fromLifetime.add(key);
  }
  return out;
}

function insightValue(row: Json): number | null {
  const values = Array.isArray(row["values"]) ? (row["values"] as Json[]) : [];
  const last = values[values.length - 1];
  const tv = (row["total_value"] as Json | undefined)?.["value"];
  const v = last !== undefined ? last["value"] : tv;
  return count(v);
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** An Instagram permalink's shortcode (/p/, /reel/, /reels/ or /tv/ on
 * instagram.com, with or without www); null for anything else. Matching by
 * shortcode alone is safe: a code names one media whichever path shows it. */
export function igShortcode(ref: string): string | null {
  let u: URL;
  try {
    u = new URL(ref);
  } catch {
    return null;
  }
  if (!/^(?:www\.)?instagram\.com$/iu.test(u.hostname)) return null;
  const m = /^\/(?:p|reels?|tv)\/([A-Za-z0-9_-]+)\/?$/u.exec(u.pathname);
  return m ? (m[1] as string) : null;
}

export type FacebookRef = { kind: "post"; id: string } | { kind: "video"; id: string } | { kind: "permalink"; url: string };

/** What a Facebook post_ref names: a post id (<page>_<post>), a Reel's video
 * id, or a permalink whose ids are not numeric (looked up in the listing). */
export function facebookRef(ref: string): FacebookRef | null {
  if (/^\d+_\d+$/u.test(ref)) return { kind: "post", id: ref };
  if (/^\d+$/u.test(ref)) return { kind: "video", id: ref }; // the poster's fallback for a Reel is its video id
  let u: URL;
  try {
    u = new URL(ref);
  } catch {
    return null;
  }
  if (!/^(?:www\.|m\.|web\.)?facebook\.com$/iu.test(u.hostname)) return null;
  const path = u.pathname.replace(/\/+$/u, "");
  let m = /^\/(?:reel|watch)\/(\d+)$/u.exec(path) ?? /^\/[^/]+\/videos\/(?:[^/]+\/)?(\d+)$/u.exec(path);
  if (m) return { kind: "video", id: m[1] as string };
  m = /^\/(\d+)\/posts\/(\d+)$/u.exec(path);
  if (m) return { kind: "post", id: `${m[1]}_${m[2]}` };
  if (path === "/permalink.php" || path === "/story.php") {
    const story = u.searchParams.get("story_fbid") ?? "";
    const id = u.searchParams.get("id") ?? "";
    if (/^\d+$/u.test(story) && /^\d+$/u.test(id)) return { kind: "post", id: `${id}_${story}` };
    return null;
  }
  if (/^\/[^/]+\/posts\/[^/]+$/u.test(path)) return { kind: "permalink", url: normFacebookUrl(ref) };
  return null;
}

/** A Facebook URL for comparison: host without www/m, no query, no trailing slash. */
export function normFacebookUrl(ref: string): string {
  try {
    const u = new URL(ref.startsWith("/") ? `https://www.facebook.com${ref}` : ref);
    return `facebook.com${u.pathname.replace(/\/+$/u, "")}`.toLowerCase();
  } catch {
    return ref;
  }
}

/** The permalink -> id map, one JSON file in the state dir. */
class IdCache {
  private readonly path: string;
  private map: Map<string, string> | null = null;

  constructor(stateDir: string) {
    this.path = join(stateDir, "post-metrics-ids.json");
  }

  private load(): Map<string, string> {
    if (this.map) return this.map;
    this.map = new Map();
    try {
      const j = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (j && typeof j === "object" && !Array.isArray(j)) {
        for (const [k, v] of Object.entries(j as Record<string, unknown>)) if (typeof v === "string") this.map.set(k, v);
      }
    } catch {
      // none yet, or unreadable: start empty (it is only a cache)
    }
    return this.map;
  }

  get(key: string): string | undefined {
    return this.load().get(key);
  }

  putAll(entries: [string, string][]): void {
    const m = this.load();
    let changed = false;
    for (const [k, v] of entries) {
      if (m.get(k) === v) continue;
      m.delete(k);
      m.set(k, v);
      changed = true;
    }
    if (!changed) return;
    while (m.size > CACHE_MAX) m.delete(m.keys().next().value as string);
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(m)), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch {
      // a cache that cannot be written only costs a listing next time
    }
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class MetaMetricsReader {
  private readonly d: MetricsDeps;
  private readonly g: Graph;
  private readonly cache: IdCache;

  constructor(d: MetricsDeps) {
    this.d = d;
    this.g = new Graph(d);
    this.cache = new IdCache(d.stateDir);
  }

  /** The insights token, or null: then the poster's token reads fields only. */
  private insightsToken(): string | null {
    const ref = this.d.cfg.insights_token;
    if (!ref) return null;
    try {
      return (this.d.readSecret ?? readSecretDefault)(ref);
    } catch {
      return null;
    }
  }

  async read(r: PostMetricRead): Promise<MetricOutcome> {
    try {
      if (r.venue === "instagram") return await this.instagram(r);
      if (r.venue === "facebook") return await this.facebook(r);
      if (r.venue === "instagram_story" || r.venue === "facebook_story") {
        return { action: "answer", status: "unavailable", detail: `${r.venue}: story metrics are not read (Meta keeps a story's insights only while it is live)` };
      }
      return { action: "answer", status: "unavailable", detail: `venue ${r.venue}: this plugin has no metrics reader for it` };
    } catch (e) {
      if (e instanceof Unavailable) return { action: "answer", status: "unavailable", detail: e.message };
      const c = classify(e);
      if (c === "not_found") return { action: "answer", status: "unavailable", detail: `${r.venue} post ${r.post_ref}: ${errText(e)}` };
      if (c === "refused") return { action: "answer", status: "unavailable", detail: `${r.venue}: Meta refused the read: ${errText(e)}` };
      return { action: "retry", detail: `${r.venue} read ${r.read_id}: ${errText(e)}` };
    }
  }

  private measured(counters: Counters, source: MetricSource, what: string, note?: string): MetricOutcome {
    const keys = Object.keys(counters);
    if (keys.length === 0) return { action: "answer", status: "unavailable", detail: `${what}: Meta returned none of the metrics${note ? ` (${note})` : ""}`, source };
    return { action: "answer", status: "measured", counters, source, observedAt: new Date(this.d.now()).toISOString(), ...(note ? { detail: note } : {}) };
  }

  // ---- Instagram ----

  private async instagram(r: PostMetricRead): Promise<MetricOutcome> {
    const id = await this.igMediaId(r);
    const what = `instagram media ${id}`;
    const token = this.insightsToken();
    let note: string | undefined;
    if (token) {
      try {
        const res = await this.g.call("GET", `/${id}/insights`, { metric: IG_INSIGHTS_METRICS }, token);
        return this.measured(insightValues(res, IG_MAP), "graph_insights", what);
      } catch (e) {
        // Rate limits and 5xx are retried; anything else (a refused token, a
        // metric Meta will not give for this media) falls back to the fields
        // read, which also decides whether the media exists at all.
        if (classify(e) === "transient" && !isUnknownError(e)) throw e;
        note = `insights not read: ${errText(e)}`;
      }
    }
    const f = await this.g.call("GET", `/${id}`, { fields: "like_count,comments_count" });
    const c: Counters = {};
    const likes = count(f["like_count"]);
    const comments = count(f["comments_count"]);
    if (likes !== null) c.likes = likes;
    if (comments !== null) c.comments = comments;
    return this.measured(c, "graph_fields", what, note);
  }

  /** The media id of an Instagram post_ref: a bare id as is; a permalink by
   * its shortcode, from the cache or the account's media listing. */
  private async igMediaId(r: PostMetricRead): Promise<string> {
    const ref = r.post_ref.trim();
    if (/^\d+$/u.test(ref)) return ref;
    const code = igShortcode(ref);
    if (!code) throw new Unavailable(`instagram post_ref ${JSON.stringify(ref.slice(0, 200))} is neither a media id nor an Instagram permalink`);
    const key = `instagram:${code}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const account = this.d.accounts.instagram;
    if (!account) throw new Unavailable("instagram: no Instagram account is configured to list its media");
    const sent = Date.parse(r.sent_at);
    const since = Number.isFinite(sent) ? sent - LISTING_SLACK_MS : 0;
    const listing = await this.g.listSince(`/${account}/media`, "id,permalink,timestamp", "timestamp", since);
    const found: [string, string][] = [];
    for (const it of listing.items) {
      const c = igShortcode(String(it["permalink"] ?? ""));
      const id = String(it["id"] ?? "");
      if (c && /^\d+$/u.test(id)) found.push([`instagram:${c}`, id]);
    }
    this.cache.putAll(found);
    const id = this.cache.get(key);
    if (id) return id;
    throw new Unavailable(`instagram: ${ref} is not among account ${account}'s media since ${new Date(since).toISOString()}${listing.complete ? "" : " (the listing has more pages than were read)"}`);
  }

  // ---- Facebook ----

  private async facebook(r: PostMetricRead): Promise<MetricOutcome> {
    const ref = facebookRef(r.post_ref.trim());
    if (!ref) throw new Unavailable(`facebook post_ref ${JSON.stringify(r.post_ref.slice(0, 200))} is neither a post or Reel id nor a Facebook post URL`);
    if (ref.kind === "video") return this.facebookReel(ref.id);
    const id = ref.kind === "post" ? ref.id : await this.fbPostId(r, ref.url);
    const what = `facebook post ${id}`;
    // The fields read (the poster's token, which holds pages_read_engagement)
    // decides whether the post exists, so it goes first.
    const f = await this.g.call("GET", `/${id}`, { fields: "id,comments.summary(true).limit(0),shares" });
    const c: Counters = {};
    const comments = count(((f["comments"] as Json | undefined)?.["summary"] as Json | undefined)?.["total_count"]);
    if (comments !== null) c.comments = comments;
    // Meta leaves `shares` out of a post that has never been shared. It is
    // read as 0 only when this same answer carries the comments summary,
    // proving Meta honoured the field list; otherwise it stays unreported.
    const shares = f["shares"];
    if (shares !== undefined) {
      const n = count((shares as Json | null)?.["count"]);
      if (n !== null) c.shares = n;
    } else if (comments !== null) {
      c.shares = 0;
    }
    const token = this.insightsToken();
    if (!token) return this.measured(c, "graph_fields", what);
    let ins: Counters;
    try {
      // period=lifetime is required: without it Meta also answers a `day`
      // series for some metrics, whose first value is 0.
      const res = await this.g.call("GET", `/${id}/insights`, { metric: FB_INSIGHTS_METRICS, period: "lifetime" }, token);
      ins = insightValues(res, FB_MAP);
    } catch (e) {
      if (classify(e) === "transient") throw e;
      return this.measured(c, "graph_fields", what, `insights not read: ${errText(e)}`);
    }
    return this.measured({ ...c, ...ins }, Object.keys(ins).length ? "graph_insights" : "graph_fields", what);
  }

  /** A Facebook Reel: its video's Reels insights (reach and plays). The
   * poster's token cannot read them, so without an insights token it is
   * unavailable, never guessed. */
  private async facebookReel(videoId: string): Promise<MetricOutcome> {
    const token = this.insightsToken();
    if (!token) throw new Unavailable(`facebook reel ${videoId}: a Reel's metrics need meta.insights_token (read_insights)`);
    const res = await this.g.call("GET", `/${videoId}/video_insights`, { metric: FB_REEL_METRICS, period: "lifetime" }, token);
    return this.measured(insightValues(res, FB_REEL_MAP), "graph_insights", `facebook reel ${videoId}`);
  }

  /** A Facebook permalink whose ids are not numeric: found in the Page's posts. */
  private async fbPostId(r: PostMetricRead, url: string): Promise<string> {
    const key = `facebook:${url}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const page = this.d.accounts.facebook;
    if (!page) throw new Unavailable("facebook: no Page is configured to list its posts");
    const sent = Date.parse(r.sent_at);
    const since = Number.isFinite(sent) ? sent - LISTING_SLACK_MS : 0;
    const listing = await this.g.listSince(`/${page}/posts`, "id,permalink_url,created_time", "created_time", since);
    const found: [string, string][] = [];
    for (const it of listing.items) {
      const p = String(it["permalink_url"] ?? "");
      const id = String(it["id"] ?? "");
      if (p && /^\d+_\d+$/u.test(id)) found.push([`facebook:${normFacebookUrl(p)}`, id]);
    }
    this.cache.putAll(found);
    const id = this.cache.get(key);
    if (id) return id;
    throw new Unavailable(`facebook: ${r.post_ref} is not among Page ${page}'s posts since ${new Date(since).toISOString()}${listing.complete ? "" : " (the listing has more pages than were read)"}`);
  }
}

/** Meta's "An unknown error has occurred" (code 1, whatever the HTTP status)
 * is what it answers for a metric a media type does not support (IG Media
 * Insights reference), so on an insights call it falls back to the fields
 * read rather than being retried until muster gives up. */
function isUnknownError(e: unknown): boolean {
  return e instanceof GraphError && e.code === 1;
}
