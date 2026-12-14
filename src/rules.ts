// The sending rules: what makes a draft sendable on a site. Pure functions,
// run twice: by the pre-approval check (draft_checks) and again on the claim,
// before anything opens a browser.

import { codePointLength, findMentions, firstHiddenChar, xWeightedLength } from "./text.ts";
import type { AdapterBase, OutboundTarget, SiteLimits, TargetKind } from "./sites/types.ts";

export interface DraftForRules {
  venue: string;
  target: OutboundTarget;
  body: string;
  /** width/height: absent before the bytes are read; 0 when the bytes do not
   * say. A venue with an aspect rule refuses 0 and skips absent (the claim
   * runs the rules again with them after the re-hash). */
  media: { ref: string; contentType: string; size: number; width?: number; height?: number }[];
}

export interface SiteRuleConfig {
  enabled: boolean;
  allowMentions: boolean;
  /** Overrides the site's post/reply length limit (e.g. a longer-post account). */
  maxLength?: number;
}

export interface Violation {
  rule: string;
  detail: string;
}

export function checkDraft(d: DraftForRules, adapter: AdapterBase | undefined,
  cfg: SiteRuleConfig | undefined): Violation[] {
  if (!adapter || !cfg || !cfg.enabled) {
    return [{ rule: "venue", detail: `venue ${JSON.stringify(d.venue)} is not a site this plugin posts to (enabled: ${enabledHint(adapter, cfg)})` }];
  }
  const out: Violation[] = [];
  const t = adapter.parseTarget(d.target);
  if (!t.ok) {
    out.push({ rule: "target", detail: t.detail });
    return out;
  }
  const kind = t.kind;
  const L = adapter.limits;

  // A story venue publishes no text: its body's rules would refuse a draft
  // for words nobody sees.
  if (!L.bodyNotPublished) out.push(...textRules(d, L, cfg, kind));


  const images = d.media.filter((m) => m.contentType.startsWith("image/"));
  const videos = d.media.filter((m) => m.contentType.startsWith("video/"));
  for (const m of d.media) {
    if (!L.mediaTypes[kind].includes(m.contentType)) {
      out.push({ rule: "media-type", detail: `${m.ref} is ${m.contentType}; a ${d.venue} ${kind} takes ${L.mediaTypes[kind].join(", ") || "no media"}` });
    }
    const cap = m.contentType.startsWith("video/") ? L.maxVideoBytes : L.maxImageBytes;
    if (m.size > cap) out.push({ rule: "media-size", detail: `${m.ref} is ${m.size} bytes; ${d.venue} takes at most ${cap}` });
  }
  if (images.length > L.maxImages[kind]) {
    out.push({ rule: "media-count", detail: `${images.length} images; a ${d.venue} ${kind} takes at most ${L.maxImages[kind]}` });
  }
  if (videos.length > L.maxVideos[kind]) {
    out.push({ rule: "media-count", detail: `${videos.length} videos; a ${d.venue} ${kind} takes at most ${L.maxVideos[kind]}` });
  }
  if (!L.mixMedia && images.length && videos.length) {
    out.push({ rule: "media-mix", detail: `${d.venue} does not mix images and a video in one ${kind}` });
  }
  if (L.minMedia !== undefined && d.media.length < L.minMedia) {
    out.push({ rule: "media-count", detail: `a ${d.venue} ${kind} needs at least ${L.minMedia} medium${L.minMedia === 1 ? "" : "s"}` });
  }
  if (L.imageAspect) {
    const { min, max } = L.imageAspect;
    for (const m of images) {
      if (m.width === undefined || m.height === undefined) continue; // not measured yet (the claim's first pass, before the re-hash)
      if (!m.width || !m.height) {
        out.push({ rule: "media-aspect", detail: `${m.ref}: its pixel size could not be read; ${d.venue} needs an aspect ratio between ${min} and ${max}` });
        continue;
      }
      const r = m.width / m.height;
      if (r < min || r > max) {
        out.push({ rule: "media-aspect", detail: `${m.ref} is ${m.width}x${m.height} (ratio ${r.toFixed(3)}); ${d.venue} takes ${min} to ${max}` });
      }
    }
  }
  return out;
}

/** The rules about a published body's text. */
function textRules(d: DraftForRules, L: SiteLimits, cfg: SiteRuleConfig, kind: TargetKind): Violation[] {
  const out: Violation[] = [];
  const hidden = firstHiddenChar(d.body);
  if (hidden) out.push({ rule: "hidden-char", detail: `the body holds an invisible character ${hidden.codePoint} at offset ${hidden.index}` });

  if (!cfg.allowMentions) {
    const m = findMentions(d.body);
    if (m.length) out.push({ rule: "mention", detail: `the body would tag ${m.map((x) => "@" + x).join(", ")}; mentions are off for ${d.venue}` });
  }

  if (L.exactText && (d.body !== d.body.trim() || d.body.includes("\r"))) {
    out.push({ rule: "exact-text", detail: `the body has leading or trailing whitespace or a carriage return; ${d.venue} posts are matched by their exact text` });
  }

  const empty = d.body.trim() === "";
  if (empty && !(L.emptyBodyWithMedia && d.media.length > 0)) {
    out.push({ rule: "empty", detail: d.media.length ? `${d.venue} needs text beside media` : "the body is empty" });
  }

  const max = cfg.maxLength ?? L.maxLength[kind];
  const len = L.lengthRule === "x-weighted" ? xWeightedLength(d.body) : codePointLength(d.body);
  if (len > max) {
    out.push({ rule: "length", detail: `the body is ${len} ${L.lengthRule === "x-weighted" ? "weighted characters (URLs count 23)" : "characters"}; ${d.venue} ${kind} allows ${max}` });
  }
  if (L.maxHashtags !== undefined) {
    const tags = countHashtags(d.body);
    if (tags > L.maxHashtags) out.push({ rule: "hashtags", detail: `the body has ${tags} hashtags; ${d.venue} allows ${L.maxHashtags}` });
  }
  return out;
}

/** `#tag` words: a `#` not preceded by a word character, then a letter, digit or `_`. */
export function countHashtags(body: string): number {
  return [...body.matchAll(/(?<![\p{L}\p{N}_&])[#＃][\p{L}\p{N}_]/gu)].length;
}

function enabledHint(adapter: AdapterBase | undefined, cfg: SiteRuleConfig | undefined): string {
  if (!adapter) return "unknown venue";
  return cfg ? "off in config" : "not configured";
}

export function describe(vs: Violation[]): string {
  return vs.map((v) => `rule ${v.rule}: ${v.detail}`).join("; ");
}
