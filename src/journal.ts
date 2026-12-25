// The attempt journal: an append-only JSON-lines file, fsynced on every
// record. Its one job is that a draft is clicked AT MOST ONCE, across crashes
// and restarts:
//
//   claimed  -> the draft was handed to us (nothing done yet)
//   refused  -> we decided not to send it; nothing was clicked
//   open     -> written and fsynced IMMEDIATELY BEFORE the click
//   outcome  -> after the click: posted | unknown (never "failed"). An API
//               venue's unknown may later be followed by an `adopted` posted
//               outcome: the last outcome wins.
//   resolved -> the owner settled an open/unknown attempt by hand
//   reported -> muster recorded our result
//
// An API venue that shares each post to a story (meta.share_to_story) adds,
// AFTER a posted outcome and before the result is reported:
//
//   story_open    -> written and fsynced IMMEDIATELY BEFORE the story's
//                    irreversible call
//   story_outcome -> posted | failed (nothing published) | unknown
//
// The posted outcome then carries `story_wanted`. A story is made only in the
// same run that posted, never on a later run: a draft with a `story_open` is
// never storied again, and a posted outcome with `story_wanted` but no story
// record (a crash between the two) is reported as "story not published". A
// story never changes the draft's own result.
//
// A draft with an `open` record is never attempted again. An `open` with no
// outcome (a crash between the record and the click, or during it) counts as
// unknown: it may have posted. While a site has an unresolved attempt, nothing
// more is posted there until the owner resolves it.

import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { isStoryVenue } from "./sites/types.ts";

export type JournalRecord =
  | { t: "claimed"; draft_id: number; venue: string; target_kind: string; target_ref: string; body_sha256: string; at: number }
  | { t: "refused"; draft_id: number; code: string; detail: string; at: number }
  | { t: "open"; draft_id: number; venue: string; at: number }
  | { t: "outcome"; draft_id: number; state: "posted" | "unknown"; ref?: string; post_id?: string; detail: string; at: number; adopted?: boolean; story_wanted?: boolean }
  | { t: "resolved"; draft_id: number; as: "posted" | "not_posted"; ref?: string; note?: string; at: number }
  | { t: "reported"; draft_id: number; ok: boolean; status: string; at: number }
  | { t: "story_open"; draft_id: number; at: number }
  | { t: "story_outcome"; draft_id: number; state: "posted" | "failed" | "unknown"; ref?: string; detail: string; at: number };

export type Phase = "claimed" | "refused" | "open" | "unknown" | "posted" | "resolved_posted" | "resolved_not_posted";

export interface DraftState {
  draftId: number;
  venue: string;
  claimed?: Extract<JournalRecord, { t: "claimed" }>;
  refused?: Extract<JournalRecord, { t: "refused" }>;
  open?: Extract<JournalRecord, { t: "open" }>;
  outcome?: Extract<JournalRecord, { t: "outcome" }>;
  resolved?: Extract<JournalRecord, { t: "resolved" }>;
  reported?: Extract<JournalRecord, { t: "reported" }>;
  storyOpen?: Extract<JournalRecord, { t: "story_open" }>;
  storyOutcome?: Extract<JournalRecord, { t: "story_outcome" }>;
}

export function phaseOf(s: DraftState): Phase {
  if (s.resolved) return s.resolved.as === "posted" ? "resolved_posted" : "resolved_not_posted";
  if (s.open) return s.outcome ? s.outcome.state : "open";
  if (s.refused) return "refused";
  return "claimed";
}

/** An attempt that may have posted and that the owner has not settled. */
export function isUnresolved(s: DraftState): boolean {
  const p = phaseOf(s);
  return p === "open" || p === "unknown";
}

/** The result to report to muster for a settled draft, or null when there is
 * none to report (still open/unknown, or a bare claim the caller still holds).
 *
 * A story venue's refusal also says `nothing_sent` (muster's assertion that
 * nothing reached the venue, which lets the owner retry it): a refusal is
 * written only when no `open` record exists, i.e. the publishing call was
 * never made. An unknown outcome is never reported, so never carries it. */
export function resultFor(s: DraftState): { ok: boolean; external_ref: string; post_id?: string; detail: string; nothing_sent?: true } | null {
  switch (phaseOf(s)) {
    case "posted":
      return { ok: true, external_ref: s.outcome?.ref ?? "", ...(s.outcome?.post_id ? { post_id: s.outcome.post_id } : {}), detail: (s.outcome?.detail ?? "") + storyNote(s) };
    case "resolved_posted":
      return { ok: true, external_ref: s.resolved?.ref ?? "", detail: "the owner confirmed it was posted" + (s.resolved?.note ? `: ${s.resolved.note}` : "") };
    case "resolved_not_posted":
      return { ok: false, external_ref: "", detail: "not posted: the owner confirmed the earlier attempt did not post" + (s.resolved?.note ? `: ${s.resolved.note}` : "") };
    case "refused":
      return { ok: false, external_ref: "", detail: `not sent: ${s.refused?.detail ?? ""}`, ...(isStoryVenue(s.venue) ? { nothing_sent: true as const } : {}) };
    default:
      return null;
  }
}

/** What became of a posted draft's story, for its result detail ("" when no
 * story was wanted). It never changes the result's `ok`. */
export function storyNote(s: DraftState): string {
  const o = s.storyOutcome;
  if (o?.state === "posted") return `; story ${o.ref ?? ""}`.trimEnd();
  if (o?.state === "failed") return `; story FAILED: ${o.detail}`;
  if (o?.state === "unknown") return `; story outcome UNKNOWN (not retried): ${o.detail}`;
  if (s.storyOpen) return "; story outcome UNKNOWN (not retried): the plugin stopped during the story call";
  if (s.outcome?.story_wanted) {
    return s.outcome.adopted
      ? "; story not published: the post was found only after an unknown outcome"
      : "; story not published: the plugin stopped between the post and its story";
  }
  return "";
}

export class JournalCorrupt extends Error {}

export class Journal {
  readonly path: string;
  readonly readOnly: boolean;
  private states = new Map<number, DraftState>();

  /** readOnly: for a reader that does not hold the lock (`status`). It never
   * creates, repairs or appends: a torn tail is skipped in memory only, since
   * it may be the lock holder's append still in flight. Only the lock holder
   * repairs. */
  constructor(path: string, opts: { readOnly?: boolean } = {}) {
    this.path = path;
    this.readOnly = !!opts.readOnly;
    if (!this.readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    const raw = readFileSync(this.path, "utf8");
    let text = raw;
    // A torn final line is a record whose fsync never returned, so whatever it
    // was guarding (a click) never ran: drop it, durably.
    if (raw.length && !raw.endsWith("\n") && this.readOnly) {
      text = raw.slice(0, raw.lastIndexOf("\n") + 1);
    } else if (raw.length && !raw.endsWith("\n")) {
      const keep = raw.lastIndexOf("\n") + 1;
      const fd = openSync(this.path, "r+");
      try {
        ftruncateSync(fd, Buffer.byteLength(raw.slice(0, keep)));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      text = raw.slice(0, keep);
    }
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (line === "") return;
      let rec: JournalRecord;
      try {
        rec = JSON.parse(line) as JournalRecord;
      } catch {
        throw new JournalCorrupt(`journal ${this.path} line ${i + 1} is not JSON; refusing to run (fix or move it aside)`);
      }
      this.apply(rec);
    });
  }

  private apply(r: JournalRecord): void {
    let s = this.states.get(r.draft_id);
    if (!s) {
      s = { draftId: r.draft_id, venue: "" };
      this.states.set(r.draft_id, s);
    }
    switch (r.t) {
      case "claimed": s.claimed = r; s.venue = r.venue; break;
      case "refused": s.refused = r; break;
      case "open": s.open = r; s.venue = r.venue; break;
      case "outcome": s.outcome = r; break;
      case "resolved": s.resolved = r; break;
      case "reported": s.reported = r; break;
      case "story_open": s.storyOpen = r; break;
      case "story_outcome": s.storyOutcome = r; break;
      default: throw new JournalCorrupt(`unknown journal record ${JSON.stringify(r)}`);
    }
  }

  /** Append one record and fsync it before returning. Throws on any I/O error. */
  append(r: JournalRecord): void {
    if (this.readOnly) throw new Error("this journal was opened read-only");
    const created = !existsSync(this.path);
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, JSON.stringify(r) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (created) fsyncDir(dirname(this.path));
    this.apply(r);
  }

  get(draftId: number): DraftState | undefined {
    return this.states.get(draftId);
  }

  all(): DraftState[] {
    return [...this.states.values()].sort((a, b) => a.draftId - b.draftId);
  }

  /** Has a click ever been armed for this draft? Then it is never tried again. */
  everOpened(draftId: number): boolean {
    return !!this.states.get(draftId)?.open;
  }

  unresolved(venue?: string): DraftState[] {
    return this.all().filter((s) => isUnresolved(s) && (venue === undefined || s.venue === venue));
  }

  /** When the last click was armed on `venue` (ms), or null. Pacing reads it. */
  lastOpenAt(venue: string): number | null {
    let last: number | null = null;
    for (const s of this.states.values()) {
      if (s.open && s.venue === venue && (last === null || s.open.at > last)) last = s.open.at;
    }
    return last;
  }
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some platforms cannot fsync a directory; the file's own fsync still holds.
  }
}

/** How often a held lock's mtime is refreshed, and how old it must be before a
 * holder on ANOTHER host counts as dead. */
export const LOCK_BEAT_MS = 15_000;
export const LOCK_STALE_MS = 120_000;

/** Lock paths this process holds right now. */
const held = new Set<string>();

/** One process per state dir: a lock file naming its holder ("<pid> <host>").
 * A lock left by a dead process is taken over.
 *
 * A pid alone cannot tell: in a container the daemon is always pid 1, so after
 * a power cut it found its own pid in the file and refused forever. The host
 * settles it: on this host our own pid, not held by us, is a leftover, and any
 * other pid can be probed. A holder on another host (a second pod on the same
 * volume) cannot be probed, so it is live while it keeps the mtime fresh. */
export function acquireLock(path: string, host: string = hostname()): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const key = resolve(path);
  const mine = `${process.pid} ${host}`;
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, mine);
      closeSync(fd);
      held.add(key);
      const beat = setInterval(() => {
        try {
          const now = new Date();
          if (readFileSync(path, "utf8") === mine) utimesSync(path, now, now);
        } catch {
          /* gone: nothing to refresh */
        }
      }, LOCK_BEAT_MS);
      beat.unref();
      return () => {
        clearInterval(beat);
        held.delete(key);
        try {
          if (readFileSync(path, "utf8") === mine) {
            // only our own lock is removed
            unlinkSync(path);
          }
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const [pidText = "", holderHost] = readFileSync(path, "utf8").trim().split(" ");
      const pid = Number(pidText);
      if (pid && holderAlive(path, key, pid, holderHost, host)) {
        throw new Error(`another muster-social (pid ${pid}${holderHost ? ` on ${holderHost}` : ""}) holds ${path}`);
      }
      unlinkSync(path);
    }
  }
  throw new Error(`could not take the lock ${path}`);
}

function holderAlive(path: string, key: string, pid: number, holderHost: string | undefined, host: string): boolean {
  // Written by 0.6.1 or older: no host, so only the pid can be asked.
  if (holderHost === undefined) return pidAlive(pid);
  if (holderHost !== host) return Date.now() - statSync(path).mtimeMs < LOCK_STALE_MS;
  if (pid === process.pid) return held.has(key);
  return pidAlive(pid);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
