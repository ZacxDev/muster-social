// Post metrics from Meta's Graph API: the engagement counters of a post this
// plugin sent to Instagram or Facebook, read when muster asks (its post-metric
// reads: +24h, +72h, +7d after the send).
//
// The rule every branch keeps: a counter is sent only when Meta returned it.
// A metric missing from Meta's answer is OMITTED, never 0; a post that cannot
// be found is `unavailable` with no counters, never zeros. ONE EXCEPTION, by
// Meta's own semantics: Facebook leaves a post's `shares` field out when it
// was never shared, so `shares` is sent as 0 when the same answer carries the
// comments summary (proof Meta honoured the field list), and left out
// otherwise. A failure that may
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
// A read names the post by post_id: the venue's own id the poster reported
// on send, beside its permalink (muster schedules a read only for a post sent
// with one, so nothing is looked up by URL). Instagram: the media id.
// Facebook: a post id (<page>_<post>), or a Reel's video id (digits only).

import type { Counters, CounterKey, PostMetricRead } from "../muster/client.ts";
import { Graph, GraphError, describeSecret, readSecretDefault, type MetaDeps } from "./meta.ts";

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

/** Facebook Reel video insights, period lifetime: plays only. Measured live
 * (Graph v24.0, 2026-12-24): a Reel's video_insights offers
 * post_video_likes_by_reaction_type, post_video_avg_time_watched,
 * post_video_social_actions, post_video_view_time, blue_reels_play_count,
 * fb_reels_total_plays, fb_reels_replay_count, post_video_retention_graph and
 * post_video_followers. It offers NO reach or impressions metric, and asking
 * for any name not on that list (post_impressions_unique was) fails the WHOLE
 * request with 400 "(#100) The value must be a valid insights metric", so no
 * Reel counter was ever read. Only fb_reels_total_plays is asked for. */
export const FB_REEL_METRICS = "fb_reels_total_plays";
const FB_REEL_MAP: Readonly<Record<string, CounterKey>> = {
  fb_reels_total_plays: "views",
};

export interface MetricsDeps extends MetaDeps {
  /** Where the reader says, ONCE, that a configured insights token cannot be
   * read (never its value). */
  log?: (msg: string) => void;
}

/** What the reader will read with: the insights token, or the poster's fields. */
export interface TokenState {
  mode: "insights" | "fields";
  /** Configured but unreadable (or empty): loud, it is a misconfiguration. */
  broken: boolean;
  detail: string;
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
  // Code 1 ("An unknown error has occurred") arrives transient (Graph marks
  // codes 1, 2, 4, 17, 341 so): not answered, the lease lapses and the read
  // is handed out again (muster settles it missing a day past due if it
  // never clears) — never a fields answer hiding a passing insights failure.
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

export type FacebookRef = { kind: "post"; id: string } | { kind: "video"; id: string };

/** What a Facebook post_id names: a post (<page>_<post>) or a Reel's video
 * (digits only, as the poster reports a Reel). null for anything else. */
export function facebookRef(postId: string): FacebookRef | null {
  if (/^\d+_\d+$/u.test(postId)) return { kind: "post", id: postId };
  if (/^\d+$/u.test(postId)) return { kind: "video", id: postId };
  return null;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class MetaMetricsReader {
  private readonly d: MetricsDeps;
  private readonly g: Graph;

  constructor(d: MetricsDeps) {
    this.d = d;
    this.g = new Graph(d);
  }

  private tokenWarned = false;

  /** What reads will use now: the insights token, the poster's fields, and
   * whether a CONFIGURED insights token cannot be read (never its value). */
  tokenState(): TokenState {
    const ref = this.d.cfg.insights_token;
    if (!ref) return { mode: "fields", broken: false, detail: "fields only (no meta.insights_token)" };
    let v: string | null;
    let why = "it is empty or unset";
    try {
      v = (this.d.readSecret ?? readSecretDefault)(ref);
    } catch (e) {
      v = null;
      why = errText(e);
    }
    if (v) return { mode: "insights", broken: false, detail: `insights (meta.insights_token from ${describeSecret(ref)}), else fields` };
    return { mode: "fields", broken: true, detail: `meta.insights_token is configured (${describeSecret(ref)}) but cannot be read: ${why}; reading fields only` };
  }

  /** The insights token, or null: then the poster's token reads fields only.
   * A configured token that cannot be read is said once, loudly. */
  private insightsToken(): string | null {
    const ref = this.d.cfg.insights_token;
    if (!ref) return null;
    try {
      const v = (this.d.readSecret ?? readSecretDefault)(ref);
      if (v) {
        this.tokenWarned = false;
        return v;
      }
    } catch {
      // said below
    }
    if (!this.tokenWarned) {
      this.tokenWarned = true;
      this.d.log?.(`post metrics: WARNING ${this.tokenState().detail}`);
    }
    return null;
  }

  async read(r: PostMetricRead): Promise<MetricOutcome> {
    try {
      if (r.venue === "instagram") return await this.instagram(r);
      if (r.venue === "facebook") return await this.facebook(r);
      return { action: "answer", status: "unavailable", detail: `venue ${r.venue}: this plugin has no metrics reader for it` };
    } catch (e) {
      if (e instanceof Unavailable) return { action: "answer", status: "unavailable", detail: e.message };
      const c = classify(e);
      if (c === "not_found") return { action: "answer", status: "unavailable", detail: `${r.venue} post ${r.post_id}: ${errText(e)}` };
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
    const id = r.post_id.trim();
    if (!/^\d+$/u.test(id)) throw new Unavailable(`instagram post_id ${JSON.stringify(id.slice(0, 200))} is not a media id`);
    const what = `instagram media ${id}`;
    const token = this.insightsToken();
    let note: string | undefined;
    if (token) {
      try {
        const res = await this.g.call("GET", `/${id}/insights`, { metric: IG_INSIGHTS_METRICS }, token);
        return this.measured(insightValues(res, IG_MAP), "graph_insights", what);
      } catch (e) {
        // Rate limits, 5xx and Meta's unknown error (code 1) are retried;
        // anything else (a refused token or permission) falls back to the
        // fields read, which also decides whether the media exists at all.
        if (classify(e) === "transient") throw e;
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

  // ---- Facebook ----

  private async facebook(r: PostMetricRead): Promise<MetricOutcome> {
    const ref = facebookRef(r.post_id.trim());
    if (!ref) throw new Unavailable(`facebook post_id ${JSON.stringify(r.post_id.slice(0, 200))} is neither a post id nor a Reel's video id`);
    if (ref.kind === "video") return this.facebookReel(ref.id);
    const id = ref.id;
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

  /** A Facebook Reel: its video's Reels insights (plays; Meta has no Reel reach). The
   * poster's token cannot read them, so without an insights token it is
   * unavailable, never guessed. */
  private async facebookReel(videoId: string): Promise<MetricOutcome> {
    const token = this.insightsToken();
    if (!token) throw new Unavailable(`facebook reel ${videoId}: a Reel's metrics need meta.insights_token (read_insights)`);
    const res = await this.g.call("GET", `/${videoId}/video_insights`, { metric: FB_REEL_METRICS, period: "lifetime" }, token);
    return this.measured(insightValues(res, FB_REEL_MAP), "graph_insights", `facebook reel ${videoId}`);
  }
}
