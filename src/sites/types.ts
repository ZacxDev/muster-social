// The seam between the poster and a site: a small browser driver (real one in
// src/browser/playwright.ts, fake one in the tests) and the per-site adapter.

export type Venue = "x" | "linkedin" | "instagram" | "facebook" | "instagram_story" | "facebook_story";

export const VENUES: readonly Venue[] = ["x", "linkedin", "instagram", "facebook", "instagram_story", "facebook_story"];

/** The story-only venues: a draft there is published as a story of its one
 * medium on the same account as `instagram` / `facebook`, with no feed post,
 * and its body is not published (Meta's story calls take no text). */
export const STORY_VENUES: readonly Venue[] = ["instagram_story", "facebook_story"];

export function isStoryVenue(v: string): boolean {
  return (STORY_VENUES as readonly string[]).includes(v);
}

export function isVenue(v: string): v is Venue {
  return (VENUES as readonly string[]).includes(v);
}

/** Checks the driver runs on the RESOLVED element, in the page, immediately
 * before acting on it (src/sites/target.ts). */
export interface ActionGuard {
  /** Refuse an element that matches, sits inside, or contains any of these. */
  forbid?: readonly string[];
  /** Refuse an element inside a button whose text or aria-label is one of these
   * (lower-case, exact), or a submit-type button. */
  labels?: readonly string[];
  /** Refuse an element that does not itself match one of these. */
  require?: readonly string[];
}

export interface ActionOpts {
  guard?: ActionGuard;
  /** Runs after the element is resolved and passed the guard, and before the
   * action: the gate's journal record goes here, so record and click concern
   * the same element. A throw here cancels the action. */
  beforeAct?: () => unknown;
}

/** A driver action refused because of what its target element is. */
export class ForbiddenTarget extends Error {}

/** What a site adapter may do to a page. Every read is html(): the page's
 * serialised DOM, parsed by the adapter (src/sites/dom.ts). Every action
 * resolves its selector to ONE element first and acts on that element. */
export interface BrowserDriver {
  goto(url: string): Promise<void>;
  html(): Promise<string>;
  /** Click the element, then insert `text` as typed input. */
  insertText(selector: string, text: string, opts?: ActionOpts): Promise<void>;
  /** Attach files: set them on a file input, or (viaChooser) click a trigger
   * and answer the file chooser it opens. */
  attachFiles(selector: string, paths: string[], opts?: ActionOpts & { viaChooser?: boolean }): Promise<void>;
  /** One trusted click on the first match. */
  click(selector: string, opts?: ActionOpts): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export type TargetKind = "post" | "reply";

export interface OutboundTarget {
  kind: string;
  ref: string;
}

/** A medium ready to attach: the bytes were hashed and written to `path` by the
 * plugin itself, so what is attached is what was approved. */
export interface LocalMedia {
  ref: string;
  path: string;
  contentType: string;
  size: number;
  sha256: string;
}

export interface SiteLimits {
  /** Body length limit for a new post and for a reply. */
  maxLength: { post: number; reply: number };
  /** How length is counted. */
  lengthRule: "x-weighted" | "code-points";
  /** Media types accepted for a post and for a reply. */
  mediaTypes: { post: readonly string[]; reply: readonly string[] };
  maxImages: { post: number; reply: number };
  maxVideos: { post: number; reply: number };
  /** May images and a video share one post? */
  mixMedia: boolean;
  /** May a body be empty when there are media? */
  emptyBodyWithMedia: boolean;
  /** Byte caps per medium kind. */
  maxImageBytes: number;
  maxVideoBytes: number;
  /** The body must be posted byte for byte as approved: no leading or
   * trailing whitespace and no \r, which an API may strip or rewrite (the
   * read-back and adoption match the text exactly). */
  exactText?: boolean;
  /** A post needs at least this many media (Instagram: 1). */
  minMedia?: number;
  /** At most this many `#hashtags` in the body (Instagram: 30). */
  maxHashtags?: number;
  /** Every image's width / height must lie in [min, max] (Instagram: 4:5 to 1.91:1). */
  imageAspect?: { min: number; max: number };
  /** The body is NOT published (a story venue: Meta's story calls take no
   * text), so the rules about its text (length, hashtags, mentions, hidden
   * characters, exact text) do not apply. Default: published. */
  bodyNotPublished?: boolean;
}

/** The single gate to the irreversible click. The poster builds it: it writes
 * the attempt journal's `open` record (fsync) and then clicks, once. A second
 * call throws. An adapter has no other way to click a submit control. */
export type SubmitGate = (selector: string) => Promise<void>;

export interface PostContext {
  driver: BrowserDriver;
  body: string;
  media: LocalMedia[];
  target: { kind: TargetKind; ref: string };
  /** The account the owner configured for this site. */
  account: string;
  submit: SubmitGate;
  allowMentions: boolean;
  log: (msg: string) => void;
}

/** Why nothing was sent: the click never happened. */
export interface Refused {
  phase: "refused";
  code: RefusalCode;
  detail: string;
}

/** After the click only two outcomes exist. */
export interface Clicked {
  phase: "clicked";
  state: "posted" | "unknown";
  /** For posted: the post's URL (reported as external_ref). */
  ref?: string;
  /** For posted: the venue's own id of the post (an API venue's media, post
   * or video id; never a URL), reported beside ref as the result's post_id.
   * Unset for a story: a story is never read for metrics. */
  postId?: string;
  detail: string;
  /** An API venue sharing its posts to a story (meta.share_to_story): what
   * the story is made of. Set only on a posted outcome, and only from the
   * post's own hosted, hash-checked media. */
  story?: StorySource;
}

/** A story's medium: one of its post's own hosted URLs (the same URL the
 * publisher fetched for the post, whose bytes were checked against the
 * approved hash). */
export interface StorySource {
  kind: "image" | "video";
  url: string;
}

/** A story's outcome. `failed`: nothing was published (it failed before its
 * gate). `unknown`: the irreversible call was made and did not answer with an
 * id. A story never changes its post's outcome. */
export type StoryOutcome =
  | { state: "posted"; ref: string; detail: string }
  | { state: "failed" | "unknown"; detail: string };

export interface ApiStoryContext {
  account: string;
  source: StorySource;
  /** The story's own gate: journals `story_open` (fsync), then the call, once. */
  submit: ApiSubmitGate;
  keepAlive: () => Promise<void>;
  log: (msg: string) => void;
}

export type PostOutcome = Refused | Clicked;

export type RefusalCode =
  | "not_signed_in"
  | "wrong_account"
  | "bad_target"
  | "not_own_post"
  | "no_composer"
  | "text_mismatch"
  | "mention_link"
  | "media_count"
  | "button_disabled"
  | "duplicate_present"
  | "page_not_loaded"
  | "attach_failed"
  | "token"
  | "media_host"
  | "container_error"
  | "publish_limit";

export interface SessionState {
  signedIn: boolean;
  account: string | null;
  detail: string;
}

/** What every adapter kind shares: the sending rules run on these. */
export interface AdapterBase {
  venue: Venue;
  limits: SiteLimits;
  /** Parse a target's ref into the site's id; null with a reason if malformed. */
  parseTarget(t: OutboundTarget): { ok: true; kind: TargetKind; ref: string } | { ok: false; detail: string };
}

/** A browser-driven adapter (X, LinkedIn). */
export interface SiteAdapter extends AdapterBase {
  kind?: "browser";
  /** Load the site and report who is signed in. Never types or clicks. */
  checkSession(driver: BrowserDriver): Promise<SessionState>;
  /** Post one approved draft. Every check before the gate; read-back after. */
  post(ctx: PostContext): Promise<PostOutcome>;
  /** Selectors of the irreversible submit controls. Outside the gate, no driver
   * action may touch an element that is, contains or sits inside one. */
  submitSelectors: readonly string[];
  /** Labels (lower-case, exact) of the site's post/reply/comment buttons: an
   * element inside a button with one of these is refused outside the gate too. */
  submitLabels: readonly string[];
}

export function refused(code: RefusalCode, detail: string): Refused {
  return { phase: "refused", code, detail };
}

// --- the API adapter kind: no browser -----------------------------------------

/** A medium for an API adapter: the bytes that were hashed, in memory. */
export interface ApiMedia {
  ref: string;
  bytes: Uint8Array;
  contentType: string;
  size: number;
  sha256: string;
}

/** The single gate to the irreversible API call. The poster builds it: it
 * refuses once the claim's lease is nearly spent, writes the attempt journal's
 * `open` record (fsync), and only then runs `call`, once. A second call throws.
 * Everything an adapter does before it is reversible (uploads, unpublished
 * containers); the call it wraps is the one that makes the post public.
 *
 * It THROWS only when it refuses to arm (nothing was called): let that throw
 * through. Once armed, the call's own failure is RETURNED, never thrown, so an
 * adapter cannot mistake "the call failed" for "nothing was sent". */
export type ApiSubmitGate = <T>(call: () => Promise<T>) => Promise<{ ok: true; value: T } | { ok: false; error: unknown }>;

export interface ApiPostContext {
  body: string;
  /** sha256 of the approved body (the read-back matches captions by it). */
  bodySha256: string;
  media: ApiMedia[];
  target: { kind: TargetKind; ref: string };
  /** The account the owner configured for this venue (an id). */
  account: string;
  submit: ApiSubmitGate;
  /** Renew muster's claim lease while slow, reversible work runs (best effort). */
  keepAlive: () => Promise<void>;
  log: (msg: string) => void;
}

/** The account check: `permanent` problems (no token, a token that is invalid,
 * expired or missing a scope, the wrong account) refuse a draft; others (the
 * API could not be reached) only defer its verdict. */
export type AccountCheck =
  | { ok: true; detail: string }
  | { ok: false; permanent: boolean; detail: string };

/** A search for a post this plugin may already have made. */
export type FindResult =
  | { state: "found"; ref: string; postId?: string; detail: string }
  | { state: "none"; detail: string }
  /** More than one match, or the listing could not be read in full. */
  | { state: "unsure"; detail: string };

export interface ApiAdapter extends AdapterBase {
  kind: "api";
  /** The token is valid, holds this venue's scopes, and reaches the account. */
  checkAccount(account: string): Promise<AccountCheck>;
  /** Post one approved draft. Every check before the gate; read-back after. */
  post(ctx: ApiPostContext): Promise<PostOutcome>;
  /** Find the account's own post whose text hashes to `bodySha256`, made at or
   * after `sinceMs`. Used to adopt a post whose outcome was unknown. */
  findPost(account: string, bodySha256: string, sinceMs: number): Promise<FindResult>;
  /** Is every post also to be shared to a story (meta.share_to_story)? */
  sharesStories?: boolean;
  /** Publish a story from a posted outcome's `story` source. Runs only after
   * the post's outcome is journaled as posted. */
  shareStory?(ctx: ApiStoryContext): Promise<StoryOutcome>;
}

export type Adapter = SiteAdapter | ApiAdapter;

export function isApiAdapter(a: Adapter | undefined): a is ApiAdapter {
  return a?.kind === "api";
}
