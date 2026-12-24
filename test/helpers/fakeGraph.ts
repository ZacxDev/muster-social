// A fake Graph API (the Instagram and Facebook edges this plugin uses) plus a
// fake media host, on one loopback server. Shapes follow Meta's reference for
// each edge. It is deliberately stricter than it needs to be where the real
// one is strict (publishing a container that is not FINISHED, attaching a
// photo that is not unpublished) and deliberately IGNORES `since` on the
// listings, so the plugin's own time filter is what the tests exercise.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import type { AddressInfo } from "node:net";

export const VERSION = "v24.0";
export const TOKEN = "EAAfaketoken0123456789abcdef";
export const APP_TOKEN = "1234567890|fakeappsecret0123456789";
export const MEDIA_AUTH = "Bearer media-secret-0123456789";
export const IG = "17841400000000001";
export const PAGE = "100000000000001";
/** A read-only insights token (meta.insights_token): the insights edges take it, nothing else does. */
export const INSIGHTS_TOKEN = "test-insights-token";
export const ALL_SCOPES = ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement", "pages_manage_posts"];

type Status = "IN_PROGRESS" | "FINISHED" | "ERROR" | "EXPIRED" | "PUBLISHED";

export interface Container {
  id: string;
  imageUrl?: string;
  carouselItem: boolean;
  children: string[];
  caption?: string;
  mediaType: string;
  polls: number;
  /** Statuses returned on successive polls; the last one repeats. */
  script: Status[];
  published: boolean;
}

/** A Facebook Page Reel video (video_reels start .. finish). */
export interface ReelVideo {
  id: string;
  /** The hosted URL rupload fetched, once uploaded. */
  fileUrl?: string;
  description?: string;
  aiGenerated?: boolean;
  /** video_status on successive status reads after the upload; the last repeats. */
  uploadScript: string[];
  polls: number;
  finished: boolean;
  /** video_status / publish_status on reads after finish; the last repeats. */
  publishScript: string[];
  publishPolls: number;
  postId?: string;
  /** Made by video_stories start (a story's video, never listed under /videos). */
  story?: boolean;
}

/** A published story (Instagram STORIES container, Facebook photo or video story). */
export interface Story {
  id: string;
  venue: "instagram" | "facebook";
  kind: "image" | "video";
  /** The hosted URL the story's medium was fetched from. */
  url: string;
  at: number;
  /** story_open records in the journal when this story was published. */
  storyOpensAtPublish: number | null;
  /** `open` records in the journal when this story was published (a story
   * venue's story goes through the post's gate). */
  opensAtPublish: number | null;
}

export interface Published {
  id: string;
  venue: "instagram" | "facebook";
  text: string;
  at: number;
  permalink: string;
  media: string[];
  /** Was the journal's open record for the draft on disk when this was made? */
  journalOpenAtPublish: boolean | null;
}

/** A post's metrics as the Graph API reports them. Shapes follow Meta's IG
 * Media Insights, Page Insights and Video Insights references. */
export interface MetricObject {
  /** Fields a GET /{id}?fields=... answers (absent ones are left out, as Meta does). */
  fields?: Record<string, unknown>;
  /** Lifetime value per insights metric; a metric not listed is not answered. */
  insights?: Record<string, number>;
  /** Metrics Meta ALSO answers as a `day` series (first value 0) when the
   * request carries no period=lifetime (as it does for some Page metrics). */
  dayToo?: string[];
  /** Answer the `day` series too even with period=lifetime (to test parsing). */
  alwaysBoth?: boolean;
  /** /{video}/video_insights instead of /{id}/insights. */
  reel?: boolean;
  insightsError?: { status: number; code: number; message: string };
  fieldsError?: { status: number; code: number; message: string };
}

/** Every metric a Facebook Reel's /{video}/video_insights offers: the list
 * Meta itself returned for a Reel asked with no metric param (Graph v24.0,
 * measured 2026-12-24). There is no reach or impressions metric among them. */
export const REEL_INSIGHTS_METRICS: ReadonlySet<string> = new Set([
  "post_video_likes_by_reaction_type", "post_video_avg_time_watched", "post_video_social_actions",
  "post_video_view_time", "blue_reels_play_count", "fb_reels_total_plays", "fb_reels_replay_count",
  "post_video_retention_graph", "post_video_followers",
]);

// A hosted file is named by its path: like any static file server, a query
// string on its URL is ignored (the stripping below, at each lookup).
export class FakeGraph {
  server!: Server;
  url = "";
  clock: () => number;
  scopes = [...ALL_SCOPES];
  tokenValid = true;
  /** Seconds since the epoch; 0 = never. */
  tokenExpiresAt = 0;
  /** An error message that echoes the token (to test redaction). */
  echoTokenInErrors = false;
  containers = new Map<string, Container>();
  photos = new Map<string, { url: string; published: boolean }>();
  posts: Published[] = [];
  hosted = new Map<string, Uint8Array>();
  /** Status script for each NEW container, by build order (index 0 = first built). */
  containerScripts: Status[][] = [];
  /** Facebook reel videos, and the scripts each NEW one takes. */
  videos = new Map<string, ReelVideo>();
  reelUploadScript = ["uploading", "upload_complete"];
  reelPublishScript = ["published"];
  ruploadFail = 0; // rupload answers 500
  /** Does /{page}/posts list Facebook Reels? (Meta's reference does not say.) */
  reelsInPosts = false;
  /** Override what /videos says of a finished video's publish status. */
  videoListedPublished: boolean | null = null;
  /** Every rupload request: its auth header and file_url header. */
  ruploads: { auth: string | undefined; fileUrl: string | undefined; path: string }[] = [];
  /** Form params of every IG container created. */
  containerForms: Record<string, string>[] = [];
  defaultScript: Status[] = ["IN_PROGRESS", "FINISHED"];
  stories: Story[] = [];
  /** The story's publishing call (media_publish of a STORIES container,
   * photo_stories, video_stories finish) answers 500 without publishing. */
  storyFail = 0;
  /** Faults. */
  publishDropAnswer = 0; // publish, then destroy the socket (answer lost)
  publishFailBefore = 0; // answer 500 without publishing
  photoFail = 0; // /photos answers 500
  listingFail = 0; // listings answer 500
  /** Listing calls that do not show posts made after this time (replica lag). */
  hideNewerFromListings = 0;
  hideUntilMs = 0;
  serveOtherBytes = false;
  pageSize = 50;
  /** Page listings by time (next/previous links, NO cursors), as the Graph API
   * does when a listing is asked with `since`/`until`. Also on whenever a
   * request carries `since`. */
  timePaging = false;
  /** Instagram's content_publishing_limit answer. */
  quotaUsage = 0;
  quotaTotal = 100;
  /** The media host answers PUT with a redirect to this path instead. */
  putRedirectTo: string | null = null;
  /** A post read back by id shows this text instead of its own. */
  readBackText: string | null = null;
  /** The bearer each debug_token call carried. */
  debugAuth: (string | undefined)[] = [];
  /** Where the poster's journal lives, to record what it held at publish time. */
  journalPath: string | null = null;
  draftForText = new Map<string, number>();
  requests: { method: string; path: string; query: string; auth: string | undefined; body: string }[] = [];
  /** Post metrics, by object id (an IG media id, a FB post id, a Reel video id). */
  metricObjects = new Map<string, MetricObject>();
  private seq = 1000;

  constructor(clock: () => number) {
    this.clock = clock;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: String(e), code: 1 } }));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  publishCount(venue?: "instagram" | "facebook"): number {
    return this.posts.filter((p) => !venue || p.venue === venue).length;
  }

  /** Put a post on an account directly (one made earlier, or by hand). */
  addPost(venue: "instagram" | "facebook", text: string, at: number): Published {
    const id = venue === "instagram" ? String(++this.seq) : `${PAGE}_${++this.seq}`;
    const p: Published = { id, venue, text, at, permalink: `https://example.com/${venue}/p/${id}`, media: [], journalOpenAtPublish: null };
    this.posts.push(p);
    return p;
  }

  private nextId(): string {
    return String(++this.seq);
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private send(res: ServerResponse, status: number, json: unknown): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(json));
  }

  private err(res: ServerResponse, status: number, message: string, code = 100): void {
    const m = this.echoTokenInErrors ? `${message} (token ${TOKEN})` : message;
    this.send(res, status, { error: { message: m, type: "OAuthException", code, fbtrace_id: "x" } });
  }

  private time(ms: number): string {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "+0000");
  }

  private journalHasOpen(text: string): boolean | null {
    if (!this.journalPath) return null;
    const id = this.draftForText.get(text);
    if (id === undefined || !existsSync(this.journalPath)) return false;
    return readFileSync(this.journalPath, "utf8").split("\n").some((l) => {
      try {
        const r = JSON.parse(l) as { t: string; draft_id: number };
        return r.t === "open" && r.draft_id === id;
      } catch {
        return false;
      }
    });
  }

  private storyOpens(t = "story_open"): number | null {
    if (!this.journalPath) return null;
    if (!existsSync(this.journalPath)) return 0;
    return readFileSync(this.journalPath, "utf8").split("\n").filter((l) => l.includes(`"t":"${t}"`)).length;
  }

  private addStory(venue: "instagram" | "facebook", kind: "image" | "video", url: string): Story {
    const st: Story = { id: venue === "instagram" ? this.nextId() : `${PAGE}_${this.nextId()}`, venue, kind, url, at: this.clock(), storyOpensAtPublish: this.storyOpens(), opensAtPublish: this.storyOpens("open") };
    this.stories.push(st);
    return st;
  }

  private status(c: Container): Status {
    if (c.published) return "PUBLISHED";
    const s = c.script[Math.min(c.polls, c.script.length - 1)] ?? "FINISHED";
    return s;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", this.url);
    const raw = await this.body(req);
    const method = req.method ?? "";
    this.requests.push({ method, path: u.pathname, query: u.search, auth: req.headers.authorization, body: raw.toString("latin1") });

    // ---- the media host ----
    const put = /^\/admin\/social\/([0-9a-f]{64})\.(jpg|png|mp4)$/u.exec(u.pathname);
    if (put && method === "PUT") {
      if (this.putRedirectTo) {
        res.statusCode = 307;
        res.setHeader("Location", this.putRedirectTo);
        res.end();
        return;
      }
      if (req.headers["x-media-auth"] !== MEDIA_AUTH) return this.send(res, 401, { error: "no" });
      const sha = createHash("sha256").update(raw).digest("hex");
      if (sha !== put[1]) return this.send(res, 400, { error: "hash" });
      this.hosted.set(u.pathname.replace("/admin/social/", ""), new Uint8Array(raw));
      return this.send(res, 201, { ok: true });
    }
    const get = /^\/social\/([0-9a-f]{64}\.(?:jpg|png|mp4))$/u.exec(u.pathname);
    if (get && method === "GET") {
      const b = this.hosted.get(get[1] as string);
      if (!b) return this.send(res, 404, { error: "none" });
      res.statusCode = 200;
      res.end(this.serveOtherBytes ? Buffer.from([...b, 0]) : Buffer.from(b));
      return;
    }

    // ---- Facebook's rupload host (a reel's hosted file) ----
    const rup = /^\/video-upload\/(v\d+\.\d+)\/(\d+)$/u.exec(u.pathname);
    if (rup && method === "POST") {
      const fileUrl = req.headers["file_url"] as string | undefined;
      this.ruploads.push({ auth: req.headers.authorization, fileUrl, path: u.pathname });
      if (req.headers.authorization !== `OAuth ${TOKEN}`) return this.err(res, 400, "Invalid OAuth access token", 190);
      if (rup[1] !== VERSION) return this.err(res, 400, "unknown version");
      if (this.ruploadFail > 0) {
        this.ruploadFail--;
        return this.err(res, 500, "An unexpected error has occurred", 2);
      }
      const v = this.videos.get(rup[2] as string);
      if (!v) return this.err(res, 400, "no such video");
      if (!fileUrl || !this.hosted.has(fileUrl.replace(/^.*\/social\//u, "").replace(/\?.*$/su, ""))) return this.err(res, 400, "the file could not be fetched", 6000);
      v.fileUrl = fileUrl;
      return this.send(res, 200, { success: true });
    }

    // ---- the Graph API ----
    if (!u.pathname.startsWith(`/${VERSION}/`)) return this.err(res, 400, "unknown version");
    const path = u.pathname.slice(VERSION.length + 1);
    const form = method === "POST" ? new URLSearchParams(raw.toString()) : new URLSearchParams();
    const q = u.searchParams;

    if (path === "/debug_token" && method === "GET") {
      this.debugAuth.push(req.headers.authorization);
      const by = req.headers.authorization;
      if ((by !== `Bearer ${TOKEN}` && by !== `Bearer ${APP_TOKEN}`) || q.get("input_token") !== TOKEN) return this.err(res, 400, "Invalid OAuth access token", 190);
      return this.send(res, 200, { data: { app_id: "1", type: "PAGE", is_valid: this.tokenValid, expires_at: this.tokenExpiresAt, scopes: this.scopes,
        ...(this.tokenValid ? {} : { error: { message: "Session has expired", code: 190 } }) } });
    }
    const ins = /^\/(\d+(?:_\d+)?)\/(insights|video_insights)$/u.exec(path);
    if (ins && method === "GET") {
      if (req.headers.authorization !== `Bearer ${INSIGHTS_TOKEN}`) return this.err(res, 403, "(#10) requires read_insights", 10);
      return this.insights(res, ins[1] as string, ins[2] === "video_insights", q);
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return this.err(res, 400, "Invalid OAuth access token", 190);
    if (!this.tokenValid) return this.err(res, 400, "Error validating access token", 190);
    const need = (scope: string) => {
      if (this.scopes.includes(scope)) return false;
      this.err(res, 403, `(#200) requires ${scope}`, 200);
      return true;
    };

    if (path === `/${IG}` && method === "GET") return this.send(res, 200, { id: IG, username: "example_brand" });
    if (path === `/${PAGE}` && method === "GET") return this.send(res, 200, { id: PAGE, name: "Example Page" });

    // Instagram containers
    if (path === `/${IG}/media` && method === "POST") {
      if (need("instagram_content_publish")) return;
      const id = this.nextId();
      const script = this.containerScripts.shift() ?? this.defaultScript;
      const children = (form.get("children") ?? "").split(",").filter(Boolean);
      if (form.get("media_type") === "CAROUSEL") {
        if (children.length < 2 || children.length > 10) return this.err(res, 400, "a carousel takes 2 to 10 children");
        for (const ch of children) {
          const c = this.containers.get(ch);
          if (!c || !c.carouselItem || this.status(c) !== "FINISHED") return this.err(res, 400, `child ${ch} is not a FINISHED carousel item`);
        }
      } else if (form.get("media_type") === "REELS" || (form.get("media_type") === "STORIES" && form.has("video_url"))) {
        const v = form.get("video_url") ?? "";
        if (!this.hosted.has(v.replace(/^.*\/social\//u, "").replace(/\?.*$/su, ""))) return this.err(res, 400, "the video could not be fetched");
      } else if (!form.get("image_url")) {
        return this.err(res, 400, "image_url is required");
      }
      // Meta, IG User Media reference: is_ai_generated is "Not available for carousel children".
      if (form.get("is_carousel_item") === "true" && form.has("is_ai_generated")) {
        return this.err(res, 400, "is_ai_generated is not available for carousel children");
      }
      this.containerForms.push(Object.fromEntries(form.entries()));
      if (form.get("media_type") === "STORIES" && form.has("caption")) return this.err(res, 400, "stories take no caption");
      const imageUrl = form.get("image_url") ?? form.get("video_url");
      if (imageUrl && form.get("image_url")) {
        const name = imageUrl.replace(/^.*\/social\//u, "").replace(/\?.*$/su, "");
        if (!this.hosted.has(name)) return this.err(res, 400, "the image could not be fetched");
      }
      const caption = form.get("caption");
      this.containers.set(id, {
        id, carouselItem: form.get("is_carousel_item") === "true", children, mediaType: form.get("media_type") ?? "IMAGE",
        polls: 0, script, published: false, ...(imageUrl ? { imageUrl } : {}), ...(caption !== null ? { caption } : {}),
      });
      return this.send(res, 200, { id });
    }
    if (path === `/${IG}/content_publishing_limit` && method === "GET") {
      if (need("instagram_content_publish")) return;
      return this.send(res, 200, { data: [{ quota_usage: this.quotaUsage, config: { quota_total: this.quotaTotal, quota_duration: 86400 } }] });
    }
    if (path === `/${IG}/media_publish` && method === "POST") {
      if (need("instagram_content_publish")) return;
      if (this.publishFailBefore > 0) {
        this.publishFailBefore--;
        return this.err(res, 500, "An unexpected error has occurred", 2);
      }
      const c = this.containers.get(form.get("creation_id") ?? "");
      if (!c) return this.err(res, 400, "no such container");
      if (this.status(c) !== "FINISHED") return this.err(res, 400, `the container is ${this.status(c)}`, 9007);
      if (c.mediaType === "STORIES") {
        if (this.storyFail > 0) {
          this.storyFail--;
          return this.err(res, 500, "An unexpected error has occurred", 2);
        }
        c.published = true;
        const st = this.addStory("instagram", c.imageUrl?.endsWith(".mp4") ? "video" : "image", c.imageUrl ?? "");
        return this.send(res, 200, { id: st.id });
      }
      c.published = true;
      const text = c.caption ?? "";
      const p = this.addPost("instagram", text, this.clock());
      p.media = c.children.length ? c.children : [c.id];
      p.journalOpenAtPublish = this.journalHasOpen(text);
      if (this.publishDropAnswer > 0) {
        this.publishDropAnswer--;
        req.socket.destroy();
        return;
      }
      return this.send(res, 200, { id: p.id });
    }
    if (path === `/${IG}/media` && method === "GET") {
      if (need("instagram_basic")) return;
      return this.listing(res, "instagram", q);
    }

    // Facebook
    if (path === `/${PAGE}/photos` && method === "POST") {
      if (need("pages_manage_posts")) return;
      if (this.photoFail > 0) {
        this.photoFail--;
        return this.err(res, 500, "An unexpected error has occurred", 2);
      }
      const url = form.get("url") ?? "";
      if (!this.hosted.has(url.replace(/^.*\/social\//u, "").replace(/\?.*$/su, ""))) return this.err(res, 400, "the image could not be fetched");
      const id = this.nextId();
      this.photos.set(id, { url, published: form.get("published") !== "false" });
      return this.send(res, 200, { id });
    }
    if (path === `/${PAGE}/feed` && method === "POST") {
      if (need("pages_manage_posts")) return;
      if (this.publishFailBefore > 0) {
        this.publishFailBefore--;
        return this.err(res, 500, "An unexpected error has occurred", 2);
      }
      const att = JSON.parse(form.get("attached_media") ?? "[]") as { media_fbid: string }[];
      for (const a of att) {
        const ph = this.photos.get(a.media_fbid);
        if (!ph || ph.published) return this.err(res, 400, `photo ${a.media_fbid} is not an unpublished photo of this Page`);
      }
      const text = form.get("message") ?? "";
      const p = this.addPost("facebook", text, this.clock());
      p.media = att.map((a) => a.media_fbid);
      p.journalOpenAtPublish = this.journalHasOpen(text);
      if (this.publishDropAnswer > 0) {
        this.publishDropAnswer--;
        req.socket.destroy();
        return;
      }
      return this.send(res, 200, { id: p.id });
    }
    if (path === `/${PAGE}/photo_stories` && method === "POST") {
      if (need("pages_manage_posts")) return;
      if (this.storyFail > 0) {
        this.storyFail--;
        return this.err(res, 500, "An unexpected error has occurred", 2);
      }
      const ph = this.photos.get(form.get("photo_id") ?? "");
      if (!ph || ph.published) return this.err(res, 400, "photo_id is not an unpublished photo of this Page");
      ph.published = true;
      const st = this.addStory("facebook", "image", ph.url);
      return this.send(res, 200, { success: true, post_id: st.id });
    }
    if (path === `/${PAGE}/video_stories` && method === "POST") {
      if (need("pages_manage_posts")) return;
      const phase = form.get("upload_phase");
      if (phase === "start") {
        const id = this.nextId();
        this.videos.set(id, { id, uploadScript: [...this.reelUploadScript], polls: 0, finished: false, publishScript: ["published"], publishPolls: 0, story: true });
        return this.send(res, 200, { video_id: id, upload_url: `https://rupload.facebook.com/video-upload/${VERSION}/${id}` });
      }
      if (phase === "finish") {
        if (this.storyFail > 0) {
          this.storyFail--;
          return this.err(res, 500, "An unexpected error has occurred", 2);
        }
        const v = this.videos.get(form.get("video_id") ?? "");
        if (!v || !v.story || !v.fileUrl) return this.err(res, 400, "the story video is not uploaded");
        v.finished = true;
        const st = this.addStory("facebook", "video", v.fileUrl);
        return this.send(res, 200, { success: true, post_id: st.id });
      }
      return this.err(res, 400, "upload_phase is start or finish");
    }
    if (path === `/${PAGE}/video_reels` && method === "POST") {
      if (need("pages_manage_posts")) return;
      // Meta's sample sends start as JSON; this plugin sends a form (both are accepted by the Graph API)
      const phase = form.get("upload_phase");
      if (phase === "start") {
        const id = this.nextId();
        this.videos.set(id, { id, uploadScript: [...this.reelUploadScript], polls: 0, finished: false, publishScript: [...this.reelPublishScript], publishPolls: 0 });
        return this.send(res, 200, { video_id: id, upload_url: `https://rupload.facebook.com/video-upload/${VERSION}/${id}` });
      }
      if (phase === "finish") {
        if (this.publishFailBefore > 0) {
          this.publishFailBefore--;
          return this.err(res, 500, "An unexpected error has occurred", 2);
        }
        const v = this.videos.get(form.get("video_id") ?? "");
        if (!v || v.story || !v.fileUrl) return this.err(res, 400, "the video is not uploaded");
        if (form.get("video_state") !== "PUBLISHED") return this.err(res, 400, "video_state");
        v.finished = true;
        v.description = form.get("description") ?? "";
        v.aiGenerated = form.get("is_ai_generated") === "true";
        const text = v.description;
        const p = this.addPost("facebook", text, this.clock());
        p.media = [v.id];
        p.permalink = `/reel/${v.id}`;
        p.journalOpenAtPublish = this.journalHasOpen(text);
        if (this.publishDropAnswer > 0) {
          this.publishDropAnswer--;
          req.socket.destroy();
          return;
        }
        return this.send(res, 200, { success: true });
      }
      return this.err(res, 400, "upload_phase is start or finish");
    }
    if (path === `/${PAGE}/videos` && method === "GET") {
      if (need("pages_read_engagement")) return;
      const data = [...this.videos.values()].filter((v) => v.finished && !v.story).map((v) => {
        const p = this.posts.find((x) => x.media[0] === v.id);
        const last = v.publishScript[Math.min(Math.max(v.publishPolls - 1, 0), v.publishScript.length - 1)] ?? "published";
        const publish = this.videoListedPublished ?? last === "published";
        return { id: v.id, description: v.description ?? "", created_time: this.time(p?.at ?? 0), permalink_url: `/reel/${v.id}`,
          status: { video_status: publish ? "ready" : "processing", publishing_phase: { status: publish ? "complete" : "not_started", publish_status: publish ? "published" : "not_published" } } };
      });
      return this.send(res, 200, { data, paging: { cursors: { before: "0", after: "0" } } });
    }
    if (path === `/${PAGE}/posts` && method === "GET") {
      if (need("pages_read_engagement")) return;
      return this.listing(res, "facebook", q);
    }

    // a single object: a container's status, or a post read back by id
    const one = /^\/(\d+(?:_\d+)?)$/u.exec(path);
    if (one && method === "GET") {
      const id = one[1] as string;
      const mo = this.metricObjects.get(id);
      if (mo) {
        if (mo.fieldsError) return this.err(res, mo.fieldsError.status, mo.fieldsError.message, mo.fieldsError.code);
        const want = (q.get("fields") ?? "").split(",").map((f) => f.replace(/[.(].*$/u, ""));
        const out: Record<string, unknown> = { id };
        for (const [k, v] of Object.entries(mo.fields ?? {})) if (want.includes(k)) out[k] = v;
        return this.send(res, 200, out);
      }
      const v = this.videos.get(id);
      if (v) {
        let video: string;
        let publish = "not_published";
        if (!v.fileUrl) video = "uploading";
        else if (!v.finished) video = v.uploadScript[Math.min(v.polls++, v.uploadScript.length - 1)] ?? "upload_complete";
        else {
          const s = v.publishScript[Math.min(v.publishPolls++, v.publishScript.length - 1)] ?? "published";
          video = s === "error" ? "error" : s === "published" ? "ready" : "processing";
          publish = s === "published" ? "published" : "not_published";
        }
        const uploading = video === "uploading" ? "in_progress" : video === "error" && !v.finished ? "error" : "complete";
        return this.send(res, 200, {
          id, description: v.description ?? "", permalink_url: `/reel/${id}`,
          status: { video_status: video, uploading_phase: { status: uploading }, processing_phase: { status: v.finished ? "complete" : "not_started" },
            publishing_phase: { status: publish === "published" ? "complete" : "not_started", publish_status: publish } },
        });
      }
      const c = this.containers.get(id);
      if (c && (q.get("fields") ?? "").includes("status_code")) {
        const s = this.status(c);
        c.polls++;
        return this.send(res, 200, { id, status_code: s, status: s === "ERROR" ? "Error: media could not be fetched" : s });
      }
      const p = this.posts.find((x) => x.id === id);
      if (p) {
        const text = this.readBackText ?? p.text;
        return this.send(res, 200, p.venue === "instagram"
          ? { id, caption: text, permalink: p.permalink }
          : { id, message: text, permalink_url: p.permalink });
      }
      return this.err(res, 400, "Unsupported get request");
    }
    return this.err(res, 404, `no route ${method} ${path}`);
  }

  private insights(res: ServerResponse, id: string, video: boolean, q: URLSearchParams): void {
    const mo = this.metricObjects.get(id);
    if (!mo || !!mo.reel !== video) {
      return this.send(res, 400, { error: { message: `Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation`, type: "GraphMethodException", code: 100, error_subcode: 33 } });
    }
    if (mo.insightsError) return this.err(res, mo.insightsError.status, mo.insightsError.message, mo.insightsError.code);
    const asked = (q.get("metric") ?? "").split(",").filter(Boolean);
    // As Meta does (measured live, Graph v24.0): one name a Reel does not
    // offer fails the WHOLE video_insights request, not just that metric.
    if (video && asked.some((m) => !REEL_INSIGHTS_METRICS.has(m))) {
      return this.err(res, 400, "(#100) The value must be a valid insights metric", 100);
    }
    const lifetimeOnly = q.get("period") === "lifetime" && !mo.alwaysBoth;
    const data: unknown[] = [];
    for (const name of asked) {
      const v = mo.insights?.[name];
      if (v === undefined) continue;
      data.push({ name, period: "lifetime", values: [{ value: v }], title: name, id: `${id}/insights/${name}/lifetime` });
      if (!lifetimeOnly && (mo.dayToo ?? []).includes(name)) {
        data.push({ name, period: "day", values: [{ value: 0, end_time: "2026-01-01T08:00:00+0000" }, { value: 0, end_time: "2026-01-02T08:00:00+0000" }], title: name, id: `${id}/insights/${name}/day` });
      }
    }
    this.send(res, 200, { data, paging: { previous: "https://example.invalid/prev", next: "https://example.invalid/next" } });
  }

  private listing(res: ServerResponse, venue: "instagram" | "facebook", q: URLSearchParams): void {
    if (this.listingFail > 0) {
      this.listingFail--;
      return this.err(res, 500, "An unexpected error has occurred", 2);
    }
    // a Facebook Reel is listed under /videos only (unless reelsInPosts)
    let all = this.posts.filter((p) => p.venue === venue && (this.reelsInPosts || !p.permalink.startsWith("/reel/"))).sort((a, b) => b.at - a.at);
    if (this.hideNewerFromListings > 0) {
      this.hideNewerFromListings--;
      all = all.filter((p) => p.at < this.hideUntilMs);
    }
    if (this.timePaging || q.has("since")) {
      // time-based paging: the first page, and links only (no cursors)
      const page = all.slice(0, this.pageSize);
      const more = this.pageSize < all.length;
      const data = page.map((p) => venue === "instagram"
        ? { id: p.id, caption: p.text, timestamp: this.time(p.at), permalink: p.permalink }
        : { id: p.id, message: p.text, created_time: this.time(p.at), permalink_url: p.permalink });
      return this.send(res, 200, { data, paging: { previous: "https://example.invalid/prev?since=1", ...(more ? { next: "https://example.invalid/next?until=1" } : {}) } });
    }
    const start = Number(q.get("after") ?? "0");
    const page = all.slice(start, start + this.pageSize);
    const more = start + this.pageSize < all.length;
    const data = page.map((p) => venue === "instagram"
      ? { id: p.id, caption: p.text, timestamp: this.time(p.at), permalink: p.permalink }
      : { id: p.id, message: p.text, created_time: this.time(p.at), permalink_url: p.permalink });
    this.send(res, 200, { data, paging: { cursors: { before: String(start), after: String(start + this.pageSize) }, ...(more ? { next: "https://example.invalid/next" } : {}) } });
  }
}
