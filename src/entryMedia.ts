// Media of a draft filed for a content entry (an owner-approved content set's
// post, muster docs/plugins.md "Approved content sets"). muster already holds
// those bytes: the owner bound them to the entry. So the plugin does not look
// for them under media_root; it reads each one from muster with its own token
// (GET /plugin/v1/content-entries/{id}/media/{n}, the set's own plugin only),
// and checks the bytes before using them: their SHA-256 must be the one muster
// names for them, and their magic number the type muster names. Every other
// draft's refs still resolve under media_root (resolveRef).

import { EXT_TYPES, resolveRef, sha256Hex, sniff, type ResolvedMedia } from "./media.ts";
import { MusterError, type ContentEntryRef } from "./muster/client.ts";

/** A content entry's key (muster's entry-key rule); its media refs are
 * "<entry key>/<n>", n = 1.. in carousel order. */
export const ENTRY_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export interface ContentMediaSource {
  /** Medium n (1-based) of content entry `entryId`, as muster serves it. */
  contentMedia(entryId: number, n: number): Promise<{ bytes: Uint8Array; contentType: string; sha256: string }>;
}

export type DraftMediaResult =
  | { ok: true; media: ResolvedMedia[] }
  /** transient: muster could not be reached or was busy; worth trying again later. */
  | { ok: false; transient: boolean; detail: string };

const HEX64 = /^[0-9a-f]{64}$/u;
const KNOWN_TYPES = new Set(Object.values(EXT_TYPES));

/** Resolve a draft's media refs, in order. With `contentEntry` (the entry the
 * draft was filed for), from muster; without, from media_root. */
export async function resolveDraftMedia(o: {
  refs: string[];
  mediaRoot: string;
  contentEntry?: ContentEntryRef | undefined;
  source?: ContentMediaSource | undefined;
}): Promise<DraftMediaResult> {
  if (o.contentEntry === undefined || o.contentEntry === null) {
    const out: ResolvedMedia[] = [];
    for (const ref of o.refs) {
      const r = resolveRef(o.mediaRoot, ref);
      if (!r.ok) return { ok: false, transient: false, detail: r.detail };
      out.push(r.media);
    }
    return { ok: true, media: out };
  }
  const ce = o.contentEntry as unknown;
  const entry = typeof ce === "object" && ce !== null ? (ce as { id?: unknown }).id : undefined;
  const key = typeof ce === "object" && ce !== null ? (ce as { key?: unknown }).key : undefined;
  if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry <= 0 || typeof key !== "string" || !ENTRY_KEY_RE.test(key)) {
    return { ok: false, transient: false, detail: `content_entry ${JSON.stringify(ce)} is not {"id": <entry id>, "key": "<entry key>"}` };
  }
  if (!o.source) return { ok: false, transient: false, detail: `content entry ${entry}: this plugin has no way to read an entry's media from muster` };

  // The refs must be the entry's own, in order: <its key>/1 .. <its key>/N.
  for (let i = 0; i < o.refs.length; i++) {
    const ref = o.refs[i] as string;
    if (ref !== `${key}/${i + 1}`) {
      return { ok: false, transient: false, detail: `content entry ${entry}: media ref ${JSON.stringify(ref)} is not the entry's medium ${i + 1} (${key}/${i + 1})` };
    }
  }

  const out: ResolvedMedia[] = [];
  for (let i = 0; i < o.refs.length; i++) {
    const ref = o.refs[i] as string;
    const n = i + 1;
    let got: { bytes: Uint8Array; contentType: string; sha256: string };
    try {
      got = await o.source.contentMedia(entry, n);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof MusterError && e.retryable) return { ok: false, transient: true, detail: `${ref}: muster could not serve content entry ${entry}'s medium ${n} now: ${msg}` };
      if (e instanceof MusterError && e.kind === "not_found") {
        return { ok: false, transient: false, detail: `${ref}: muster has no medium ${n} of content entry ${entry} for this plugin (or no route for content media: a muster too old for content sets): ${msg}` };
      }
      return { ok: false, transient: false, detail: `${ref}: muster refused content entry ${entry}'s medium ${n}: ${msg}` };
    }
    const want = got.sha256.trim().toLowerCase();
    if (!HEX64.test(want)) return { ok: false, transient: false, detail: `${ref}: muster named no SHA-256 for content entry ${entry}'s medium ${n}` };
    const sha = sha256Hex(got.bytes);
    if (sha !== want) {
      return { ok: false, transient: false, detail: `${ref}: the bytes muster sent hash to ${sha}, not the entry's ${want}` };
    }
    const declared = got.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const sniffed = sniff(got.bytes);
    if (!sniffed || !KNOWN_TYPES.has(sniffed) || sniffed !== declared) {
      return { ok: false, transient: false, detail: `${ref}: the bytes are ${sniffed ?? "an unknown type"}, not ${declared || "a named type"}` };
    }
    out.push({ ref, path: "", bytes: got.bytes, contentType: sniffed, size: got.bytes.length, sha256: sha });
  }
  return { ok: true, media: out };
}
