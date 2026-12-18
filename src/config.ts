// The config file (JSON). Unknown keys are refused, so a typo never silently
// turns a guard off.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkBaseUrl } from "./muster/client.ts";
import { isVenue, VENUES, type Venue } from "./sites/types.ts";

export interface SiteConfig {
  enabled: boolean;
  /** The account the browser profile must be signed in as: an X handle, or a
   * LinkedIn public-profile slug (the part after /in/). */
  account: string;
  /** Minimum time between two posts on this site. */
  min_gap_seconds: number;
  allow_mentions: boolean;
  /** Overrides the site's length limit (X: weighted characters). */
  max_length?: number;
}

/** The browser is always launched on a dedicated profile directory; the
 * plugin never attaches to the owner's everyday browser. */
export interface BrowserConfig {
  user_data_dir: string;
  /** Installed browser to launch: chrome, chrome-beta, msedge… */
  channel?: string;
  executable_path?: string;
  headless: boolean;
}

/** Where the Graph API adapter finds its secrets and its media host. Secrets
 * are named by a file path or an environment variable, never by value, and
 * never on the command line. */
export interface SecretRef {
  file?: string;
  env?: string;
}

export interface MediaHostConfig {
  /** PUT target per medium; `{sha256}` and `{ext}` are filled in. */
  put_url: string;
  /** The public URL the same bytes are served at (the publisher fetches it). */
  public_url: string;
  /** The header that carries the media host's credential. */
  auth_header: string;
  /** The header's value (a file or an env var); none = no credential sent. */
  auth?: SecretRef;
}

export interface MetaConfig {
  /** The pinned Graph API version, e.g. "v24.0". Required: never a moving default. */
  graph_version: string;
  graph_url: string;
  /** The access token: a Page access token for the Page the Instagram account is linked to. */
  token: SecretRef;
  /** Optional: an app access token, used ONLY to call debug_token on `token`.
   * Without it, `token` inspects itself. */
  app_token?: SecretRef;
  media_host: MediaHostConfig;
  /** Facebook's resumable-upload host (a Page Reel's video); default
   * https://rupload.facebook.com. The token is sent to it. */
  rupload_url?: string;
  /** Mark every Instagram post (image, carousel, Reel) and every Facebook Reel
   * as made with AI (Meta's is_ai_generated). Facebook photo/text posts cannot
   * carry it: /photos and /feed take no such field. Default false. */
  label_ai_generated?: boolean;
  /** After each Instagram and Facebook post (or Reel) is read back as
   * posted, also publish a story of it on the same network: the post's first
   * image, or its video. A story never changes the post's result. Never on
   * the story venues (instagram_story, facebook_story): their post IS a story.
   * Default false. */
  share_to_story?: boolean;
  /** Optional: a read-only token for post metrics (insights). Named by file
   * or env var like `token`; used only for the metrics reads. Without it (or
   * when it is empty) the metrics reader falls back to `token` and reads only
   * the counts that token can read (likes, comments, shares). */
  insights_token?: SecretRef;
}

export interface Config {
  server_url: string;
  allow_insecure_http: boolean;
  token_file: string;
  state_dir: string;
  media_root: string;
  claim_wait_seconds: number;
  /** Load each site to confirm the signed-in account before saying sendable. */
  check_session: boolean;
  /** Seconds between two pre-approval check sweeps. */
  check_interval_seconds: number;
  browser: BrowserConfig;
  sites: Partial<Record<Venue, SiteConfig>>;
  /** Present when a Graph API venue (META_VENUES) is configured. */
  meta?: MetaConfig;
}

export function defaultConfigPath(): string {
  const base = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  return join(base, "muster-social", "config.json");
}

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function defaults(): Omit<Config, "server_url"> {
  const cfg = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  const state = process.env["XDG_STATE_HOME"] || join(homedir(), ".local", "state");
  const data = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return {
    allow_insecure_http: false,
    token_file: join(cfg, "muster-social", "token"),
    state_dir: join(state, "muster-social"),
    media_root: join(data, "muster-social", "media"),
    claim_wait_seconds: 25,
    check_session: true,
    check_interval_seconds: 30,
    browser: { user_data_dir: join(data, "muster-social", "profile"), headless: false },
    sites: {},
  };
}

const TOP = new Set(["server_url", "allow_insecure_http", "token_file", "state_dir", "media_root", "claim_wait_seconds",
  "check_session", "check_interval_seconds", "browser", "sites", "meta"]);
const META = new Set(["graph_version", "graph_url", "token_file", "token_env", "app_token_file", "app_token_env", "media_host",
  "rupload_url", "label_ai_generated", "share_to_story", "insights_token_file", "insights_token_env"]);
const MEDIA_HOST = new Set(["put_url", "public_url", "auth_header", "auth_file", "auth_env"]);
/** The Graph API venues. The story venues publish on the same accounts as
 * instagram / facebook, and each is off unless its own sites.<venue> is set. */
export const META_VENUES: readonly Venue[] = ["instagram", "facebook", "instagram_story", "facebook_story"];
const BROWSER = new Set(["user_data_dir", "channel", "executable_path", "headless"]);
const SITE = new Set(["enabled", "account", "min_gap_seconds", "allow_mentions", "max_length"]);
const SITE_DEFAULT_GAP: Record<Venue, number> = { x: 900, linkedin: 1800, instagram: 3600, facebook: 3600, instagram_story: 3600, facebook_story: 3600 };

function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) throw new Error(`config: unknown key ${where}${k}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseConfig(raw: unknown): Config {
  if (!isObj(raw)) throw new Error("config: the file is not a JSON object");
  unknownKeys(raw, TOP, "");
  const d = defaults();
  if (typeof raw["server_url"] !== "string") throw new Error("config: server_url is required");
  const allowHttp = raw["allow_insecure_http"] === true;
  const str = (v: unknown, dflt: string, k: string) => {
    if (v === undefined) return dflt;
    if (typeof v !== "string" || !v) throw new Error(`config: ${k} is a non-empty string`);
    return resolve(expandHome(v));
  };
  const num = (v: unknown, dflt: number, k: string, min: number, max: number) => {
    if (v === undefined) return dflt;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new Error(`config: ${k} is a number ${min}..${max}`);
    return v;
  };
  const bool = (v: unknown, dflt: boolean, k: string) => {
    if (v === undefined) return dflt;
    if (typeof v !== "boolean") throw new Error(`config: ${k} is true or false`);
    return v;
  };

  const b = raw["browser"] === undefined ? {} : raw["browser"];
  if (!isObj(b)) throw new Error("config: browser is an object");
  unknownKeys(b, BROWSER, "browser.");
  const browser: BrowserConfig = {
    user_data_dir: str(b["user_data_dir"], d.browser.user_data_dir, "browser.user_data_dir"),
    headless: bool(b["headless"], false, "browser.headless"),
  };
  if (b["channel"] !== undefined) browser.channel = String(b["channel"]);
  if (b["executable_path"] !== undefined) browser.executable_path = str(b["executable_path"], "", "browser.executable_path");

  const sitesRaw = raw["sites"] === undefined ? {} : raw["sites"];
  if (!isObj(sitesRaw)) throw new Error("config: sites is an object");
  const sites: Partial<Record<Venue, SiteConfig>> = {};
  for (const [name, sv] of Object.entries(sitesRaw)) {
    if (!isVenue(name)) throw new Error(`config: unknown site sites.${name} (known: ${VENUES.join(", ")})`);
    if (!isObj(sv)) throw new Error(`config: sites.${name} is an object`);
    unknownKeys(sv, SITE, `sites.${name}.`);
    const enabled = bool(sv["enabled"], true, `sites.${name}.enabled`);
    const account = sv["account"];
    if (enabled && (typeof account !== "string" || !account.trim())) {
      throw new Error(`config: sites.${name}.account is required (${META_VENUES.includes(name) ? "the numeric account id" : "the account the browser must be signed in as"})`);
    }
    if (META_VENUES.includes(name) && typeof account === "string" && account.trim() && !/^\d{1,32}$/u.test(account.trim())) {
      throw new Error(`config: sites.${name}.account is the numeric ${name.startsWith("instagram") ? "Instagram user" : "Page"} id`);
    }
    const sc: SiteConfig = {
      enabled,
      account: typeof account === "string" ? account.trim().replace(/^@/u, "") : "",
      min_gap_seconds: num(sv["min_gap_seconds"], SITE_DEFAULT_GAP[name], `sites.${name}.min_gap_seconds`, 0, 7 * 86400),
      allow_mentions: bool(sv["allow_mentions"], false, `sites.${name}.allow_mentions`),
    };
    if (sv["max_length"] !== undefined) sc.max_length = num(sv["max_length"], 0, `sites.${name}.max_length`, 1, 100_000);
    sites[name] = sc;
  }

  let meta: MetaConfig | undefined;
  const wantsMeta = META_VENUES.some((v) => sites[v] !== undefined);
  if (raw["meta"] !== undefined || wantsMeta) {
    const mr = raw["meta"];
    if (!isObj(mr)) throw new Error("config: meta is required for instagram/facebook (and their story venues), and is an object");
    unknownKeys(mr, META, "meta.");
    const ver = mr["graph_version"];
    if (typeof ver !== "string" || !/^v\d{1,3}\.\d{1,3}$/u.test(ver)) throw new Error('config: meta.graph_version is required and pinned, like "v24.0"');
    const graphUrl = mr["graph_url"] === undefined ? "https://graph.facebook.com" : mr["graph_url"];
    if (typeof graphUrl !== "string") throw new Error("config: meta.graph_url is a string");
    const mh = mr["media_host"];
    if (!isObj(mh)) throw new Error("config: meta.media_host is required (where the media are PUT for the publisher to fetch)");
    unknownKeys(mh, MEDIA_HOST, "meta.media_host.");
    const tmpl = (k: "put_url" | "public_url") => {
      const v = mh[k];
      if (typeof v !== "string" || !v.includes("{sha256}")) throw new Error(`config: meta.media_host.${k} is a URL template holding {sha256}`);
      checkUrl(v.replaceAll("{sha256}", "0").replaceAll("{ext}", "jpg"), allowHttp, `meta.media_host.${k}`);
      return v;
    };
    const authHeader = mh["auth_header"] === undefined ? "Authorization" : mh["auth_header"];
    if (typeof authHeader !== "string" || !/^[A-Za-z0-9-]{1,64}$/u.test(authHeader)) throw new Error("config: meta.media_host.auth_header is a header name");
    const auth = secretRef(mh["auth_file"], mh["auth_env"], "meta.media_host.auth", false, str);
    const token = secretRef(mr["token_file"], mr["token_env"], "meta.token", true, str);
    const appToken = secretRef(mr["app_token_file"], mr["app_token_env"], "meta.app_token", false, str);
    const insightsToken = secretRef(mr["insights_token_file"], mr["insights_token_env"], "meta.insights_token", false, str);
    const rupload = mr["rupload_url"];
    if (rupload !== undefined && typeof rupload !== "string") throw new Error("config: meta.rupload_url is a string");
    const aiLabel = bool(mr["label_ai_generated"], false, "meta.label_ai_generated");
    const story = bool(mr["share_to_story"], false, "meta.share_to_story");
    meta = {
      graph_version: ver,
      graph_url: checkUrl(graphUrl, allowHttp, "meta.graph_url").replace(/\/+$/u, ""),
      token: token as SecretRef,
      ...(appToken ? { app_token: appToken } : {}),
      ...(insightsToken ? { insights_token: insightsToken } : {}),
      media_host: { put_url: tmpl("put_url"), public_url: tmpl("public_url"), auth_header: authHeader, ...(auth ? { auth } : {}) },
      ...(rupload !== undefined ? { rupload_url: checkUrl(rupload, allowHttp, "meta.rupload_url").replace(/\/+$/u, "") } : {}),
      ...(aiLabel ? { label_ai_generated: true } : {}),
      ...(story ? { share_to_story: true } : {}),
    };
  }

  return {
    ...(meta ? { meta } : {}),
    server_url: checkBaseUrl(raw["server_url"], allowHttp),
    allow_insecure_http: allowHttp,
    token_file: str(raw["token_file"], d.token_file, "token_file"),
    state_dir: str(raw["state_dir"], d.state_dir, "state_dir"),
    media_root: str(raw["media_root"], d.media_root, "media_root"),
    claim_wait_seconds: num(raw["claim_wait_seconds"], d.claim_wait_seconds, "claim_wait_seconds", 0, 25),
    check_session: bool(raw["check_session"], d.check_session, "check_session"),
    check_interval_seconds: num(raw["check_interval_seconds"], d.check_interval_seconds, "check_interval_seconds", 5, 3600),
    browser,
    sites,
  };
}

/** A secret named by `*_file` or `*_env`, exactly one (or neither, when optional). */
function secretRef(file: unknown, env: unknown, k: string, required: boolean,
  str: (v: unknown, d: string, k: string) => string): SecretRef | undefined {
  if (file !== undefined && env !== undefined) throw new Error(`config: give ${k}_file or ${k}_env, not both`);
  if (file !== undefined) return { file: str(file, "", `${k}_file`) };
  if (env !== undefined) {
    if (typeof env !== "string" || !/^[A-Z_][A-Z0-9_]{0,127}$/u.test(env)) throw new Error(`config: ${k}_env is an environment variable name`);
    return { env };
  }
  if (required) throw new Error(`config: ${k}_file or ${k}_env is required (the value itself never goes in the config or on the command line)`);
  return undefined;
}

/** https, or http for a loopback host (or with allow_insecure_http). */
function checkUrl(raw: string, allowHttp: boolean, k: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`config: ${k} is not a URL`);
  }
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (loopback || allowHttp))) throw new Error(`config: ${k} must be https://`);
  if (u.username || u.password) throw new Error(`config: ${k} carries no user or password`);
  return raw;
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`config: cannot read ${path} (run \`muster-social init\` to write one)`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`config: ${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseConfig(raw);
}
