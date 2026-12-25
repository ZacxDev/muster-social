#!/usr/bin/env node
// Mutation check for the safety guards: break each guard on purpose, run the
// test file that should catch it, and require that THE NAMED TEST fails (not
// just any test). Every file is restored from memory afterwards and verified
// byte-for-byte. A no-op control mutant must SURVIVE, proving the harness can
// report a survivor; a known-caught mutant must be KILLED, proving it can
// report a kill.
//
//   node scripts/mutation-check.mjs            all mutants
//   node scripts/mutation-check.mjs M03 M08    some
//
// Exit 0 only when every guard mutant is killed by its named test and both
// controls behave.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

/** id, file, find (must occur exactly once), replace, test file, killing test name (substring). */
const MUTANTS = [
  ["M00-control-noop", "src/poster.ts", "export class LeaseTooShort extends Error {}", "export class LeaseTooShort extends Error {} // mutation control: no-op", "test/poster.test.ts", null],
  ["M01-body-hash", "src/poster.ts", "if (!c.body_sha256 || sha256Hex(c.body) !== c.body_sha256) {", "if (!c.body_sha256) {", "test/poster.test.ts", "the body must hash to the approved body_sha256"],
  ["M02-media-rehash", "src/poster.ts", "if (r.sha256 !== m.sha256 || r.contentType !== m.content_type) {", "if (r.contentType !== m.content_type) {", "test/poster.test.ts", "media are re-hashed"],
  ["M03-venue-paused", "src/poster.ts", "if (open.length) {", "if (false) {", "test/poster.test.ts", "unknown after the click: NOT reported"],
  ["M04-never-rearm", "src/poster.ts", "if (prior && (prior.open || prior.refused || prior.resolved)) {", "if (prior && (prior.refused || prior.resolved)) {", "test/poster.test.ts", "crash between the journal's open record and the click"],
  ["M05-journal-before-click", "src/poster.ts", "beforeAct: () => {", "afterAct: () => {", "test/poster.test.ts", "crash between the journal's open record and the click"],
  ["M06-gate-once", "src/poster.ts", "if (gateUsed) throw new Error(\"the submit gate opens once per draft\");", "", "test/poster.test.ts", "the gate opens once"],
  ["M07-guarded-driver-element", "src/poster.ts", "const guard: ActionGuard = { forbid: adapter.submitSelectors, labels: adapter.submitLabels };", "const guard: ActionGuard = {};", "test/guard.test.ts", "X: other spellings of the Post button are refused"],
  ["M07b-guard-on-insertText", "src/poster.ts", "insertText: (s, t) => raw.insertText(s, t, { guard }),", "insertText: (s, t) => raw.insertText(s, t),", "test/guard.test.ts", "X: insertText and attachFiles"],
  ["M07c-guard-on-chooser", "src/poster.ts", "attachFiles: (s, p, o) => raw.attachFiles(s, p, { guard, ", "attachFiles: (s, p, o) => raw.attachFiles(s, p, { ", "test/guard.test.ts", "X: insertText and attachFiles"],
  ["M07d-adapter-cannot-pass-guard", "src/poster.ts", "click: (s) => raw.click(s, { guard }),", "click: ((s: string, o?: object) => raw.click(s, o ?? { guard })) as BrowserDriver[\"click\"],", "test/guard.test.ts", "an adapter cannot hand the driver its own guard"],
  ["M08-gate-require", "src/poster.ts", "guard: { require: browserAdapter.submitSelectors },", "guard: { require: [] },", "test/poster.test.ts", "the gate refuses a selector"],
  ["M08b-target-matches", "src/sites/target.ts", "if (test(() => el.matches(sel))) return", "if (false) return", "test/guard.test.ts", "targetProblem: the element itself matches"],
  ["M08c-target-closest", "src/sites/target.ts", "if (test(() => el.closest(sel))) return", "if (false) return", "test/guard.test.ts", "targetProblem: the element sits inside"],
  ["M08d-target-descendant", "src/sites/target.ts", "if (test(() => el.querySelector(sel))) return", "if (false) return", "test/guard.test.ts", "targetProblem: the element contains"],
  ["M08e-target-label", "src/sites/target.ts", "if (t && g.labels.indexOf(t) >= 0) return", "if (false) return", "test/guard.test.ts", "LinkedIn: a button labelled Post is refused"],
  ["M08f-target-submit-type", "src/sites/target.ts", "if ((btn.getAttribute(\"type\") || \"\").toLowerCase() === \"submit\") return", "if (false) return", "test/guard.test.ts", "targetProblem: a submit-type button"],
  ["M08g-target-fail-closed", "src/sites/target.ts", "      return true; // an unparsable selector fails closed", "      return false;", "test/guard.test.ts", "targetProblem: an unparsable forbid selector fails closed"],
  ["M09-after-click-only-posted-or-unknown", "src/poster.ts", "if (armed) {", "if (armed && outcome?.phase === \"clicked\") {", "test/poster.test.ts", "an adapter that throws after the click is unknown"],
  ["M10-pacing", "src/poster.ts", "return Math.max(0, last + site.min_gap_seconds * 1000 - this.d.now());", "return 0;", "test/poster.test.ts", "pacing:"],
  ["M11-x-text-mismatch", "src/sites/x.ts", "if (normalizeLines(st.text) !== normalizeLines(ctx.body)) {", "if (false) {", "test/x.test.ts", "x pre-click: the editor not holding the approved text"],
  ["M12-x-mention-link", "src/sites/x.ts", "if (!ctx.allowMentions && st.mentionLinks > 0) {", "if (false) {", "test/x.test.ts", "x pre-click: an unexpected mention link"],
  ["M13-x-allowed-mentions-bound", "src/sites/x.ts", "if (ctx.allowMentions && st.mentionLinks > findMentions(ctx.body).length) {", "if (false) {", "test/x.test.ts", "only the approved @names may be links"],
  ["M14-x-media-count", "src/sites/x.ts", "if (st.media !== want) return refused(\"media_count\"", "if (false) return refused(\"media_count\"", "test/x.test.ts", "x pre-click: the wrong media count"],
  ["M15-x-button-disabled", "src/sites/x.ts", "if (st.disabled !== false) return refused(\"button_disabled\"", "if (false) return refused(\"button_disabled\"", "test/x.test.ts", "a disabled post button"],
  ["M16-x-wrong-account", "src/sites/x.ts", "if (acct.toLowerCase() !== me.toLowerCase()) {", "if (false) {", "test/x.test.ts", "x refuses another account"],
  ["M17-x-duplicate", "src/sites/x.ts", "if (dup) return refused(\"duplicate_present\", `an identical reply", "if (false) return refused(\"duplicate_present\", `an identical reply", "test/x.test.ts", "never posted twice"],
  ["M18-x-unknown-not-posted", "src/sites/x.ts", "phase: \"clicked\", state: \"unknown\",\n      detail: `clicked once; the post was not found", "phase: \"clicked\", state: \"posted\",\n      detail: `clicked once; the post was not found", "test/x.test.ts", "a post that never appears is unknown"],
  ["M19-x-readback-since", "src/sites/x.ts", "&& (since === null || (idTimeMs(a.id, X_EPOCH_MS) ?? 0) >= since)) ?? null;", "&& true) ?? null;", "test/x.test.ts", "ignores an older identical post"],
  ["M20-li-not-own-post", "src/sites/linkedin.ts", "if (target.author !== me) {", "if (false) {", "test/linkedin.test.ts", "someone else's post is refused"],
  ["M21-li-text-mismatch", "src/sites/linkedin.ts", "if (normalizeLines(st.text) !== normalizeLines(ctx.body)) return refused(\"text_mismatch\"", "if (false) return refused(\"text_mismatch\"", "test/linkedin.test.ts", "editor text mismatch"],
  ["M22-li-wrong-account", "src/sites/linkedin.ts", "if (a.slug !== me) {", "if (false) {", "test/linkedin.test.ts", "another member"],
  ["M23-li-media-count", "src/sites/linkedin.ts", "if (st.media !== want) return refused(\"media_count\"", "if (false) return refused(\"media_count\"", "test/linkedin.test.ts", "linkedin post with media"],
  ["M24-rules-mention", "src/rules.ts", "if (!cfg.allowMentions) {", "if (false) {", "test/rules.test.ts", "mention: refused unless allowed"],
  ["M25-rules-length-boundary", "src/rules.ts", "if (len > max) {", "if (len > max + 1) {", "test/rules.test.ts", "length: X weighted 280"],
  ["M26-rules-hidden", "src/rules.ts", "if (hidden) out.push(", "if (false) out.push(", "test/rules.test.ts", "hidden-char"],
  ["M27-rules-media-mix", "src/rules.ts", "if (!L.mixMedia && images.length && videos.length) {", "if (false) {", "test/rules.test.ts", "media: count, mix, type and size"],
  ["M28-media-outside-root", "src/media.ts", "if (!real.startsWith(root + sep))", "if (false)", "test/media.test.ts", "outside media_root"],
  ["M29-media-sniff", "src/media.ts", "if (sniffed !== declared) return", "if (false) return", "test/checker.test.ts", "a media ref with no file, two files, or the wrong bytes"],
  ["M30-journal-open-is-unresolved", "src/journal.ts", "return p === \"open\" || p === \"unknown\";", "return p === \"unknown\";", "test/journal.test.ts", "crash between the journal's open record and the click"],
  ["M31-journal-unknown-never-reported", "src/journal.ts", "    case \"posted\":\n      return { ok: true, external_ref: s.outcome?.ref", "    case \"posted\":\n    case \"unknown\":\n      return { ok: true, external_ref: s.outcome?.ref", "test/poster.test.ts", "unknown after the click: NOT reported"],
  ["M32-journal-torn-tail", "src/journal.ts", "if (raw.length && !raw.endsWith(\"\\n\")) {", "if (false) {", "test/journal.test.ts", "a torn final line"],
  ["M33-client-retry", "src/muster/client.ts", "if (!(e instanceof MusterError) || !e.retryable || i >= this.attempts) throw e;", "throw e;", "test/client.test.ts", "result: retried through 5xx"],
  ["M34-client-https", "src/muster/client.ts", "if (u.protocol !== \"https:\" && !(u.protocol === \"http:\" && (loopback || allowInsecureHttp))) {", "if (false) {", "test/client.test.ts", "checkBaseUrl"],
  ["M35-pairing-0600", "src/pairing.ts", "const fd = openSync(path, \"wx\", 0o600);", "const fd = openSync(path, \"wx\", 0o644);", "test/pairing.test.ts", "writes the token 0600"],
  ["M36-checker-uploaded-sha", "src/checker.ts", "if (m.sha256 !== l.sha256) {", "if (false) {", "test/checker.test.ts", "bytes muster already holds"],
  ["M37-checker-session-account", "src/checker.ts", "if ((s.account ?? \"\").toLowerCase() !== site.account.toLowerCase()) {", "if (false) {", "test/checker.test.ts", "signed in as another account"],
  ["M38-text-link-prefix", "src/text.ts", "return shown.length >= 4 && want.startsWith(shown);", "return true;", "test/text.test.ts", "linkStandsFor"],
  ["M40-claim-hold-on-unresolved", "src/poster.ts", "if (paused.length) {", "if (false) {", "test/poster.test.ts", "readyToClaim: nothing is claimed while a site has an unresolved attempt"],
  ["M41-claim-hold-on-pacing", "src/poster.ts", "if (worst > this.maxPacingWaitMs) {", "if (false) {", "test/poster.test.ts", "pacing:"],
  ["M42-x-loaded-marker", "src/sites/x.ts", "return doc.querySelector(S.emptyState) ? { a: [] as XArticle[] } : null;", "return { a: [] as XArticle[] };", "test/x.test.ts", "a profile that did not load"],
  ["M43-li-loaded-marker", "src/sites/linkedin.ts", "return doc.querySelector(S.emptyState) ? { u: [] as LiUpdate[] } : null;", "return { u: [] as LiUpdate[] };", "test/linkedin.test.ts", "an activity page that did not load"],
  ["M44-li-comments-polled", "src/sites/linkedin.ts", "const found = await poll(d, T.loadMs, T.stepMs", "const found = await poll(d, 0, T.stepMs", "test/linkedin.test.ts", "comments that load late"],
  ["M45-li-comment-box-scoped", "src/sites/linkedin.ts", "`[data-urn=\"urn:li:activity:${activity}\"] ${p.trim()}`", "p.trim()", "test/linkedin.test.ts", "linkedin reply: a comment on the member's own post"],
  ["M46-tco-shown-url-binds", "src/text.ts", "if (bareUrl(link.href) === want) return true;", "if (bareUrl(link.href) === want || SHORTENER_HOSTS.includes(hostOf(link.href))) return true;", "test/text.test.ts", "post-1 vs post-2"],
  ["M47-x-lines-kept", "src/sites/x.ts", "if (normalizeLines(st.text) !== normalizeLines(ctx.body)) {", "if (normalizeWs(st.text) !== normalizeWs(ctx.body)) {", "test/x.test.ts", "line breaks are kept"],
  ["M48-li-lines-kept", "src/sites/linkedin.ts", "if (normalizeLines(st.text) !== normalizeLines(ctx.body)) return", "if (normalizeWs(st.text) !== normalizeWs(ctx.body)) return", "test/linkedin.test.ts", "an editor that merges lines"],
  ["M49-editor-blocks-are-lines", "src/sites/dom.ts", "if (pendingBreak && s !== \"\" && !s.endsWith(\"\\n\")) s += \"\\n\";", "", "test/x.test.ts", "a multi-line Draft.js composer"],
  ["M50-status-read-only", "src/journal.ts", "if (raw.length && !raw.endsWith(\"\\n\") && this.readOnly) {", "if (false) {", "test/journal.test.ts", "a read-only open"],
  ["M51-x-readback-author", "src/sites/x.ts", "return list.find((a) => (a.author ?? \"\").toLowerCase() === me.toLowerCase()", "return list.find((a) => true", "test/x.test.ts", "another account's identical reply is not ours"],
  ["M52-li-readback-since", "src/sites/linkedin.ts", "&& (since === null || (idTimeMs(u.activity, 0n) ?? 0) >= since)) ?? null;", "&& true) ?? null;", "test/linkedin.test.ts", "an older identical own post is not this one"],
  ["M53-li-comment-post-id", "src/sites/linkedin.ts", "cs.find((c) => c.post === post && c.author === me", "cs.find((c) => true && c.author === me", "test/linkedin.test.ts", "an identical own comment on ANOTHER post"],
  ["M54-lease-deadline", "src/poster.ts", "if (age > this.leaseMs - this.leaseMarginMs) {", "if (false) {", "test/poster.test.ts", "lease:"],
  // --- a content entry's media, read from muster ---
  ["ME01-entry-media-hash", "src/entryMedia.ts", "if (sha !== want) {", "if (false) {", "test/entryMedia.test.ts", "bytes that do not hash to muster's SHA-256"],
  ["ME02-entry-media-type", "src/entryMedia.ts", "if (!sniffed || !KNOWN_TYPES.has(sniffed) || sniffed !== declared) {", "if (false) {", "test/entryMedia.test.ts", "not the type muster names"],
  ["ME03-entry-refs-own", "src/entryMedia.ts", "if (ref !== `${key}/${i + 1}`) {", "if (!ref.endsWith(`/${i + 1}`)) {", "test/entryMedia.test.ts", "refs under another key than the entry's"],
  ["ME03b-entry-refs-order", "src/entryMedia.ts", "if (ref !== `${key}/${i + 1}`) {", "if (!ref.startsWith(`${key}/`)) {", "test/entryMedia.test.ts", "refs that are not the entry's own"],
  ["ME05-entry-media-cap-streaming", "src/muster/client.ts", "if (total > MAX_CONTENT_MEDIUM_BYTES) {", "if (false) {", "test/entryMedia.test.ts", "refused while it streams"],
  ["ME06-claim-unavailable-code", "src/poster.ts", "got.transient ? \"media_unavailable\" : \"media_missing\"", "\"media_missing\"", "test/entryMedia.test.ts", "under its own code"],
  ["ME04-entry-not-from-media-root", "src/entryMedia.ts", "if (o.contentEntry === undefined || o.contentEntry === null) {", "if (true) {", "test/entryMedia.test.ts", "media_root is not read"],
  // --- the Graph API adapter (instagram, facebook): double posting and adoption ---
  ["MM01-dup-check-found", "src/sites/meta.ts", "if (dup.state === \"found\") return refused(\"duplicate_present\"", "if (false) return refused(\"duplicate_present\"", "test/meta.test.ts", "no double post when retried"],
  ["MM02-dup-check-fails-closed", "src/sites/meta.ts", "if (dup.state === \"unsure\") return refused(\"page_not_loaded\"", "if (false) return refused(\"page_not_loaded\"", "test/meta.test.ts", "a duplicate check that cannot read the whole day"],
  ["MM03-listing-incomplete-is-unsure", "src/sites/meta.ts", "if (!listing.complete) return { state: \"unsure\"", "if (false) return { state: \"unsure\"", "test/meta.test.ts", "a duplicate check that cannot read the whole day"],
  ["MM04-adopt-exact-text", "src/sites/meta.ts", "const hits = listing.items.filter((it) => sha256Hex(textOf(it)) === bodySha256);", "const hits = listing.items.filter((it) => sha256Hex(textOf(it).trim()) === bodySha256);", "test/meta.test.ts", "adoption is exact"],
  ["MM05-adopt-not-ambiguous", "src/sites/meta.ts", "if (hits.length > 1) return { state: \"unsure\"", "if (false) return { state: \"unsure\"", "test/meta.test.ts", "adoption is exact"],
  ["MM06-adopt-since-filter", "src/sites/meta.ts", "if (Number.isFinite(t) && t < sinceMs) {", "if (false) {", "test/meta.test.ts", "adoption is exact"],
  ["MM07-adopt-only-found", "src/poster.ts", "if (f.state === \"found\") {\n        // An adopted post gets no story", "if (f.state !== \"none\") {\n        // An adopted post gets no story", "test/meta.test.ts", "adoption is exact"],
  ["MM08-adopt-since-attempt-day", "src/poster.ts", "const since = startOfUtcDay(s.open.at);", "const since = startOfUtcDay(this.d.now());", "test/meta.test.ts", "even after midnight"],
  ["MM09-adopt-runs-on-reconcile", "src/poster.ts", "    await this.adoptUnknown();\n", "\n", "test/meta.test.ts", "crash after publish"],
  ["MM10-unknown-not-posted", "src/sites/meta.ts", "return { phase: \"clicked\", state: \"unknown\", detail: `${why}; not read back", "return { phase: \"clicked\", state: \"posted\", detail: `${why}; not read back", "test/meta.test.ts", "crash after publish"],
  ["MM11-api-journal-before-call", "src/poster.ts", "J.append({ t: \"open\", draft_id: id, venue: adapter.venue, at: this.d.now() }); // fsynced before the call\n", "\n", "test/meta.test.ts", "instagram carousel"],
  ["MM12-api-gate-once", "src/poster.ts", "if (gateUsed) throw new Error(\"the API submit gate opens once per draft\");", "", "test/meta.test.ts", "the API gate opens once"],
  ["MM13-api-lease", "src/poster.ts", "if (left < this.leaseMarginMs) {\n        throw new LeaseTooShort(`the claim's lease has ${Math.round(left / 1000)}s left; under", "if (false) {\n        throw new LeaseTooShort(`the claim's lease has ${Math.round(left / 1000)}s left; under", "test/meta.test.ts", "lease: slow containers"],
  ["MM14-api-renew-extends", "src/poster.ts", "leaseUntil = Math.min(this.d.now() + this.leaseMs, claimedAt + this.maxLeaseMs);", "void 0;", "test/meta.test.ts", "lease: slow containers"],
  ["MM15-ig-finished-before-publish", "src/sites/meta.ts", "if (s.status === \"FINISHED\") return creation;", "return creation;", "test/meta.test.ts", "EXPIRED carousel container"],
  ["MM16-ig-rebuild", "src/sites/meta.ts", "for (let attempt = 0; attempt <= T.rebuilds; attempt++) {", "for (let attempt = 0; attempt <= 0; attempt++) {", "test/meta.test.ts", "EXPIRED carousel container"],
  ["MM17-scopes", "src/sites/meta.ts", "const missing = REQUIRED_SCOPES[venue].filter((s) => !have.has(s));", "const missing: string[] = [];", "test/meta.test.ts", "scope refusal"],
  ["MM18-token-expiry", "src/sites/meta.ts", "data.expires_at * 1000 <= now", "false", "test/meta.test.ts", "an expired token"],
  ["MM19-checker-permanent-refuses", "src/checker.ts", "return a.permanent ? { draftId: id, verdict: \"refused\", detail: a.detail } :", "return false ? { draftId: id, verdict: \"refused\", detail: a.detail } :", "test/meta.test.ts", "scope refusal"],
  ["MM20-carousel-max", "src/sites/meta.ts", "export const MAX_CAROUSEL = 10;", "export const MAX_CAROUSEL = 11;", "test/meta.test.ts", "carousel: at most 10 children"],
  ["MM21-media-host-hash", "src/sites/meta.ts", "if (h !== m.sha256) throw", "if (false) throw", "test/meta.test.ts", "the media host"],
  ["MM22-token-in-header-not-url", "src/sites/meta.ts", "url = this.url(path, params);", "url = this.url(path, { ...params, access_token: token });", "test/meta.test.ts", "the token never appears"],
  ["MM23-redact", "src/sites/meta.ts", "if (v && v.length >= 4) out = out.split(v).join(\"[redacted]\");", "", "test/meta.test.ts", "the token never appears"],
  ["MM24-ig-aspect", "src/rules.ts", "if (r < min || r > max) {", "if (false) {", "test/meta.test.ts", "instagram media rules"],
  // --- round-1 audit fixes ---
  ["MM25-readback-own-id-is-posted", "src/sites/meta.ts", "        if (!same) ctx.log(", "        if (!same) throw new Error(\"text differs\");\n        if (!same) ctx.log(", "test/meta.test.ts", "read-back: a GET of the id our own call returned"],
  ["MM26-exact-text-rule", "src/rules.ts", "if (L.exactText && (", "if (false && (", "test/meta.test.ts", "leading or trailing whitespace, or a carriage return"],
  ["MM27-fb-empty-body", "src/sites/meta.ts", "emptyBodyWithMedia: false, // adoption matches by exact text", "emptyBodyWithMedia: true, // adoption matches by exact text", "test/meta.test.ts", "API venues refuse an empty body"],
  ["MM27b-ig-empty-body", "src/sites/meta.ts", "emptyBodyWithMedia: false, // as on Facebook", "emptyBodyWithMedia: true, // as on Facebook", "test/meta.test.ts", "API venues refuse an empty body"],
  ["MM28-listing-sends-no-since", "src/sites/meta.ts", "const params: Record<string, string> = { fields, limit: \"50\" };", "const params: Record<string, string> = { fields, limit: \"50\", since: String(Math.floor(sinceMs / 1000)) };", "test/meta.test.ts", "listings: no `since` is sent"],
  ["MM29-next-without-cursor-incomplete", "src/sites/meta.ts", "if (!cursor) return { items, complete: false };", "if (!cursor) return { items, complete: true };", "test/meta.test.ts", "listings: no `since` is sent"],
  ["MM30-app-token-for-debug", "src/sites/meta.ts", "      inspector = app;", "      void app;", "test/meta.test.ts", "app token: when configured"],
  ["MM31-publish-limit-at-quota", "src/sites/meta.ts", "if (used >= total) return { ok: false", "if (false) return { ok: false", "test/meta.test.ts", "instagram publishing limit"],
  ["MM32-publish-limit-quota-read", "src/sites/meta.ts", "const total = typeof row?.config?.quota_total === \"number\" ? row.config.quota_total : 100;", "const total = 100;", "test/meta.test.ts", "instagram publishing limit"],
  ["MM33-publish-limit-checked", "src/sites/meta.ts", "if (!lim.ok) return refused(\"publish_limit\", lim.detail);", "if (false) return refused(\"publish_limit\", lim.detail);", "test/meta.test.ts", "instagram publishing limit"],
  ["MM34-put-no-redirect", "src/sites/meta.ts", "redirect: \"error\", ", "", "test/meta.test.ts", "the media PUT never follows a redirect"],
  ["MM35-renew-during-readback", "src/sites/meta.ts", "    if (i > 0) await ctx.keepAlive();\n", "\n", "test/meta.test.ts", "the lease is renewed during a slow read-back"],
  // --- Reels (one MP4: an Instagram REELS container, a Facebook Page Reel) ---
  ["MR01-reel-video-alone", "src/sites/meta.ts", "if (!reel && ctx.media.some((x) => x.contentType.startsWith(\"video/\"))) {", "if (false) {", "test/meta.test.ts", "the adapter refuses a video among several media"],
  ["MR02-fb-reel-upload-complete", "src/sites/meta.ts", "if (s.uploading === \"complete\") return null;", "return null;", "test/meta.test.ts", "an upload that never completes"],
  ["MR03-fb-reel-video-error-rebuilds", "src/sites/meta.ts", "if (s.video === \"error\" || s.video === \"expired\" || s.uploading === \"error\") {", "if (false) {", "test/meta.test.ts", "a video in error on every try"],
  ["MR04-fb-reel-published-before-posted", "src/sites/meta.ts", "if (s.publishing === \"published\" || s.publishing === \"complete\") {\n        const same", "if (true) {\n        const same", "test/meta.test.ts", "never read back as published is unknown"],
  ["MR05-fb-video-adopt-published-only", "src/sites/meta.ts", "if (pub !== \"published\" && pub !== \"complete\") return { state: \"unsure\"", "if (false) return { state: \"unsure\"", "test/meta.test.ts", "never read back as published is unknown"],
  ["MR06-fb-reel-unknown-not-posted", "src/sites/meta.ts", "return { phase: \"clicked\", state: \"unknown\", detail: `${why}; reel ${id}", "return { phase: \"clicked\", state: \"posted\", detail: `${why}; reel ${id}", "test/meta.test.ts", "an error after finish is unknown"],
  ["MR07-rupload-oauth-header", "src/sites/meta.ts", "headers: { Authorization: `OAuth ${token}`, file_url: fileUrl }", "headers: { Authorization: `Bearer ${token}`, file_url: fileUrl }", "test/meta.test.ts", "facebook reel: video_reels start"],
  ["MR08-reel-max-bytes", "src/sites/meta.ts", "export const MAX_REEL_BYTES = 100 * 1024 * 1024;", "export const MAX_REEL_BYTES = 100 * 1024 * 1024 + 1;", "test/meta.test.ts", "reel rules: MP4 up to MAX_REEL_BYTES"],
  ["MR09-ig-reel-share-to-feed", "src/sites/meta.ts", "share_to_feed: \"true\", ...ai });", "...ai });", "test/meta.test.ts", "instagram reel: ONE REELS container"],
  ["MR10-ai-label-only-when-configured", "src/sites/meta.ts", "d.cfg.label_ai_generated ? { is_ai_generated: \"true\" } : {}", "{ is_ai_generated: \"true\" }", "test/meta.test.ts", "instagram reel: ONE REELS container"],
  ["MR11-ai-label-on-ig-image", "src/sites/meta.ts", "{ image_url: urls[0] as string, caption: ctx.body, ...ai }", "{ image_url: urls[0] as string, caption: ctx.body }", "test/meta.test.ts", "instagram AI label: on the single IMAGE container"],
  ["MR12-ai-label-on-ig-carousel", "src/sites/meta.ts", "children: children.join(\",\"), caption: ctx.body, ...ai }", "children: children.join(\",\"), caption: ctx.body }", "test/meta.test.ts", "instagram AI label: on the single IMAGE container"],
  ["MR13-ai-label-never-on-carousel-child", "src/sites/meta.ts", "{ image_url: u, is_carousel_item: \"true\" }", "{ image_url: u, is_carousel_item: \"true\", ...ai }", "test/meta.test.ts", "instagram AI label: on the single IMAGE container"],
  // --- stories (meta.share_to_story): after the post, never instead of it ---
  ["MS01-story-call", "src/poster.ts", "        if (storyWanted && r.story) await r.story();\n", "\n", "test/meta.test.ts", "instagram carousel + stories"],
  ["MS02-story-first-image", "src/sites/meta.ts", "const url = urls[0];\n  if (!d.cfg.share_to_story", "const url = urls[urls.length - 1];\n  if (!d.cfg.share_to_story", "test/meta.test.ts", "instagram carousel + stories"],
  ["MS03-story-failure-not-result", "src/journal.ts", "return { ok: true, external_ref: s.outcome?.ref ?? \"\", ...(s.outcome?.post_id ? { post_id: s.outcome.post_id } : {}), detail: (s.outcome?.detail ?? \"\") + storyNote(s) };", "return { ok: !s.storyOutcome || s.storyOutcome.state === \"posted\", external_ref: s.outcome?.ref ?? \"\", ...(s.outcome?.post_id ? { post_id: s.outcome.post_id } : {}), detail: (s.outcome?.detail ?? \"\") + storyNote(s) };", "test/meta.test.ts", "a story failure never fails the post"],
  ["MS04-story-off-by-default", "src/sites/meta.ts", "if (!d.cfg.share_to_story || isStoryVenue(venue) || out.phase", "if (isStoryVenue(venue) || out.phase", "test/meta.test.ts", "stories off (the default)"],
  ["MS05-story-journal-before-call", "src/poster.ts", "J.append({ t: \"story_open\", draft_id: id, at: this.d.now() }); // fsynced before the call\n", "\n", "test/meta.test.ts", "instagram carousel + stories"],
  ["MS06-story-after-post-outcome", "src/poster.ts", "      J.append({ t: \"outcome\", draft_id: id, state, ...(ref ? { ref } : {}), ...(postId ? { post_id: postId } : {}), detail, ...(storyWanted ? { story_wanted: true } : {}), at: this.d.now() });\n      if (state === \"posted\") {\n        if (storyWanted && r.story) await r.story();\n", "      if (storyWanted && r.story) await r.story();\n      J.append({ t: \"outcome\", draft_id: id, state, ...(ref ? { ref } : {}), ...(postId ? { post_id: postId } : {}), detail, ...(storyWanted ? { story_wanted: true } : {}), at: this.d.now() });\n      if (state === \"posted\") {\n", "test/meta.test.ts", "instagram carousel + stories"],
  ["MS07-story-lease", "src/poster.ts", "if (left < this.leaseMarginMs) {\n        throw new LeaseTooShort(`the claim's lease has ${Math.round(left / 1000)}s left; the result goes first", "if (false) {\n        throw new LeaseTooShort(`the claim's lease has ${Math.round(left / 1000)}s left; the result goes first", "test/meta.test.ts", "lease is nearly spent"],
  ["MS08-story-crash-reported", "src/journal.ts", "  if (s.outcome?.story_wanted) {", "  if (false) {", "test/meta.test.ts", "a crash between the post and its story"],
  // --- story-only venues (instagram_story, facebook_story): the story IS the post ---
  ["MSV01-story-body-not-sent", "src/sites/meta.ts", "source: { kind, url: urls[0] as string }", "source: { kind, url: (urls[0] as string) + \"?c=\" + encodeURIComponent(ctx.body) }", "test/storyVenues.test.ts", "the body is never sent to Meta"],
  ["MSV02-story-one-medium-rule", "src/sites/meta.ts", "maxImages: { post: 1, reply: 0 },", "maxImages: { post: 2, reply: 0 },", "test/storyVenues.test.ts", "one medium only: two images"],
  ["MSV03-story-one-medium-adapter", "src/sites/meta.ts", "if (ctx.media.length !== 1) {", "if (false) {", "test/storyVenues.test.ts", "the adapter refuses two media"],
  ["MSV04-story-journal-before-publish", "src/poster.ts", "J.append({ t: \"open\", draft_id: id, venue: adapter.venue, at: this.d.now() }); // fsynced before the call\n", "\n", "test/storyVenues.test.ts", "instagram_story image"],
  ["MSV05-no-story-of-a-story", "src/sites/meta.ts", "if (!d.cfg.share_to_story || isStoryVenue(venue) || out.phase", "if (!d.cfg.share_to_story || out.phase", "test/storyVenues.test.ts", "meta.share_to_story does not apply to story venues"],
  ["MSV06-story-never-adopted", "src/sites/meta.ts", "return { state: \"unsure\", detail: `a ${venue} post carries no text", "return { state: \"found\", ref: \"guess\", detail: `a ${venue} post carries no text", "test/storyVenues.test.ts", "a crash after the open record"],
  ["MSV07-story-unknown-not-posted", "src/sites/meta.ts", "return { phase: \"clicked\", state: \"unknown\", detail: `${venue}: ${out.detail}", "return { phase: \"clicked\", state: \"posted\", detail: `${venue}: ${out.detail}", "test/storyVenues.test.ts", "a publish call that fails or whose answer is lost"],
  ["MSV08-story-refusal-nothing-sent", "src/journal.ts", "...(isStoryVenue(s.venue) ? { nothing_sent: true as const } : {})", "...({})", "test/storyVenues.test.ts", "a failure before the publishing call is refused with nothing_sent"],
  ["MSV09-story-failed-is-refused", "src/sites/meta.ts", "if (out.state === \"failed\") return refused(\"container_error\"", "if (false) return refused(\"container_error\"", "test/storyVenues.test.ts", "a failure before the publishing call is refused with nothing_sent"],
  ["MSV10-story-config-unknown-keys", "src/config.ts", "for (const k of Object.keys(obj)) if (!allowed.has(k)) throw", "for (const k of Object.keys(obj)) if (false) throw", "test/storyVenues.test.ts", "config: story venues are sites"],
  ["M39-config-unknown-keys", "src/config.ts", "for (const k of Object.keys(obj)) if (!allowed.has(k)) throw", "for (const k of Object.keys(obj)) if (false) throw", "test/config.test.ts", "unknown keys are refused"],
  ["MPM01-fb-period-lifetime", "src/sites/metaMetrics.ts", "{ metric: FB_INSIGHTS_METRICS, period: \"lifetime\" }", "{ metric: FB_INSIGHTS_METRICS }", "test/postMetrics.test.ts", "facebook post: lifetime reach 167 arrives"],
  ["MPM02-prefer-lifetime", "src/sites/metaMetrics.ts", "    if (!lifetime && (fromLifetime.has(key) || out[key] !== undefined)) continue;\n", "", "test/postMetrics.test.ts", "a lifetime entry (167) and a day entry (0)"],
  ["MPM03-missing-metric-as-zero", "src/sites/metaMetrics.ts", "  return out;\n}\n\nfunction insightValue(", "  for (const k of Object.values(map)) if (out[k] === undefined) out[k] = 0;\n  return out;\n}\n\nfunction insightValue(", "test/postMetrics.test.ts", "a metric missing from Meta's answer is omitted"],
  ["MPM04-not-found-answers-zeros", "src/sites/metaMetrics.ts", "if (c === \"not_found\") return { action: \"answer\", status: \"unavailable\",", "if (c === \"not_found\") return { action: \"answer\", status: \"measured\", counters: { likes: 0, comments: 0 }, source: \"graph_fields\", observedAt: new Date(this.d.now()).toISOString(),", "test/postMetrics.test.ts", "unknown posts are unavailable with NO counters"],
  ["MPM05-bad-id-answers-zeros", "src/sites/metaMetrics.ts", "if (e instanceof Unavailable) return { action: \"answer\", status: \"unavailable\", detail: e.message };", "if (e instanceof Unavailable) return { action: \"answer\", status: \"measured\", counters: { likes: 0 }, source: \"graph_fields\", observedAt: new Date(this.d.now()).toISOString() };", "test/postMetrics.test.ts", "unknown posts are unavailable with NO counters"],
  ["MPM06-transient-not-retried", "src/sites/metaMetrics.ts", "if (e.transient || e.status >= 500 || [4, 17, 32, 613].includes(e.code ?? -1)) return \"transient\";", "if (false) return \"transient\";", "test/postMetrics.test.ts", "transient Graph errors are not answered"],
  ["MPM07-rate-limit-codes", "src/sites/metaMetrics.ts", "[4, 17, 32, 613].includes", "[4, 17].includes", "test/postMetrics.test.ts", "transient Graph errors are not answered"],
  ["MPM08-loop-answers-a-retry", "src/postMetrics.ts", "if (out.action === \"retry\") {", "if (false) {", "test/postMetrics.test.ts", "transient Graph errors are not answered"],
  ["MPM10-fallback-source", "src/sites/metaMetrics.ts", "return this.measured(c, \"graph_fields\", what, note);", "return this.measured(c, \"graph_insights\", what, note);", "test/postMetrics.test.ts", "without an insights token: graph_fields"],
  ["MPM11-insights-not-on-insights-token", "src/sites/metaMetrics.ts", "{ metric: IG_INSIGHTS_METRICS }, token);", "{ metric: IG_INSIGHTS_METRICS });", "test/postMetrics.test.ts", "instagram: read by its media id"],
  ["MPM12-measured-needs-a-counter", "src/sites/metaMetrics.ts", "if (keys.length === 0) return", "if (false) return", "test/postMetrics.test.ts", "Meta answering none of the metrics is unavailable"],
  ["MPM13-shares-zero-only-with-summary", "src/sites/metaMetrics.ts", "} else if (comments !== null) {", "} else {", "test/postMetrics.test.ts", "facebook shares: absent beside a comments summary"],
  ["MPM16-off-backoff", "src/postMetrics.ts", "        this.nextAt = now + (this.d.offBackoffMs ?? METRICS_OFF_BACKOFF_MS);\n", "", "test/postMetrics.test.ts", "logged once and asked again 30 min later"],
  ["MPM17-reel-period-lifetime", "src/sites/metaMetrics.ts", "{ metric: FB_REEL_METRICS, period: \"lifetime\" }", "{ metric: FB_REEL_METRICS }", "test/postMetrics.test.ts", "facebook reel: its video's Reels insights arrive"],
  ["MPM38-reel-asks-a-metric-meta-lacks", "src/sites/metaMetrics.ts", "export const FB_REEL_METRICS = \"fb_reels_total_plays\";", "export const FB_REEL_METRICS = \"post_impressions_unique,fb_reels_total_plays\";", "test/postMetrics.test.ts", "facebook reel: its video's Reels insights arrive"],
  ["MPM18-daemon-metrics-guard", "src/daemon.ts", "        } catch (e) {\n          d.log(`post metrics:", "        } catch (e) {\n          throw e; d.log(`post metrics:", "test/daemon.test.ts", "their failure never stops posting"],
  ["MPM19-config-insights-env-name", "src/config.ts", "const insightsToken = secretRef(mr[\"insights_token_file\"], mr[\"insights_token_env\"], \"meta.insights_token\", false, str);", "const insightsToken = mr[\"insights_token_env\"] !== undefined ? { env: String(mr[\"insights_token_env\"]) } : undefined;", "test/config.test.ts", "meta.insights_token_env names an environment variable"],
  ["MPM20-fb-fields-on-insights-token", "src/sites/metaMetrics.ts", "const f = await this.g.call(\"GET\", `/${id}`, { fields: \"id,comments.summary(true).limit(0),shares\" });", "const f = await this.g.call(\"GET\", `/${id}`, { fields: \"id,comments.summary(true).limit(0),shares\" }, this.insightsToken() ?? undefined);", "test/postMetrics.test.ts", "facebook post: lifetime reach 167 arrives"],
  ["MPM21-send-drops-post-id", "src/sites/meta.ts", "ref: String(p[ig ? \"permalink\" : \"permalink_url\"] ?? \"\") || id, postId: id,", "ref: String(p[ig ? \"permalink\" : \"permalink_url\"] ?? \"\") || id,", "test/meta.test.ts", "stories off (the default)"],
  ["MPM22-post-id-on-a-failure", "src/muster/client.ts", "...(res.ok && res.post_id && POST_ID_RE.test(res.post_id)", "...(res.post_id && POST_ID_RE.test(res.post_id)", "test/client.test.ts", "post_id rides beside external_ref on a send only"],
  ["MPM23-post-id-not-an-id", "src/muster/client.ts", "...(res.ok && res.post_id && POST_ID_RE.test(res.post_id)", "...(res.ok && res.post_id", "test/client.test.ts", "post_id rides beside external_ref on a send only"],
  ["MPM24-journal-drops-post-id", "src/journal.ts", "...(s.outcome?.post_id ? { post_id: s.outcome.post_id } : {}), ", "", "test/journal.test.ts", "a journal survives a restart"],
  ["MPM25-ig-id-unchecked", "src/sites/metaMetrics.ts", "    if (!/^\\d+$/u.test(id)) throw new Unavailable(", "    if (false) throw new Unavailable(", "test/postMetrics.test.ts", "unknown posts are unavailable with NO counters"],
  ["MPM26-reel-id-read-as-post", "src/sites/metaMetrics.ts", "  if (/^\\d+$/u.test(postId)) return { kind: \"video\", id: postId };", "  if (/^\\d+$/u.test(postId)) return { kind: \"post\", id: postId };", "test/postMetrics.test.ts", "facebook reel: its video's Reels insights arrive"],
  ["MPM27-adopted-drops-post-id", "src/poster.ts", "...(f.postId ? { post_id: f.postId } : {}), ", "", "test/meta.test.ts", "crash after publish: the next run adopts"],
  ["MPM28-found-in-flight-drops-post-id", "src/sites/meta.ts", "\n    if (f.state === \"found\") return { phase: \"clicked\", state: \"posted\", ref: f.ref, ...(f.postId ? { postId: f.postId } : {}), ", "\n    if (f.state === \"found\") return { phase: \"clicked\", state: \"posted\", ref: f.ref, ", "test/meta.test.ts", "found by its text in flight (the publish answer lost)"],
  ["MPM29-reel-found-in-flight-drops-post-id", "src/sites/meta.ts", "\n  if (f.state === \"found\") return { phase: \"clicked\", state: \"posted\", ref: f.ref, ...(f.postId ? { postId: f.postId } : {}), ", "\n  if (f.state === \"found\") return { phase: \"clicked\", state: \"posted\", ref: f.ref, ", "test/meta.test.ts", "facebook reel: never read back as published by its id, but found"],
  ["MPM30-listing-found-drops-post-id", "src/sites/meta.ts", "return { state: \"found\", ref, ...(postId ? { postId } : {}), detail:", "return { state: \"found\", ref, detail:", "test/meta.test.ts", "crash after publish: the next run adopts"],
  ["MPM31-video-found-drops-post-id", "src/sites/meta.ts", "|| id, ...(id ? { postId: id } : {}), detail: `facebook video", "|| id, detail: `facebook video", "test/meta.test.ts", "facebook reel: finish answered but never read back"],
  ["MPM32-unreadable-token-silent", "src/sites/metaMetrics.ts", "      this.d.log?.(`post metrics: WARNING ${this.tokenState().detail}`);\n", "", "test/postMetrics.test.ts", "a configured insights token that cannot be read is said ONCE"],
  ["MPM33-unreadable-token-not-broken", "src/sites/metaMetrics.ts", "return { mode: \"fields\", broken: true, detail:", "return { mode: \"fields\", broken: false, detail:", "test/postMetrics.test.ts", "a configured insights token that cannot be read is said ONCE"],
  ["MPM34-code-1-answered", "src/sites/metaMetrics.ts", "        if (classify(e) === \"transient\") throw e;", "        if (classify(e) === \"transient\" && !(e instanceof GraphError && e.code === 1)) throw e;", "test/postMetrics.test.ts", "Meta's unknown error (code 1) is NOT answered"],
  ["MPM35-no-pass-budget", "src/postMetrics.ts", "|| this.d.now() - now >= budget)", "|| false)", "test/postMetrics.test.ts", "a slow Graph cannot hold posting"],
  ["MPM36-no-yield", "src/postMetrics.ts", "if (i > 0 && (this.d.shouldYield?.() ||", "if (i > 0 && (false ||", "test/postMetrics.test.ts", "a slow Graph cannot hold posting"],
  ["MPM37-interval-from-pass-start", "src/postMetrics.ts", "    try {\n      await this.pass(now);\n    } finally {", "    this.nextAt = now + (this.d.intervalMs ?? DEFAULT_METRICS_INTERVAL_MS);\n    try {\n      await this.pass(now);\n    } finally {", "test/postMetrics.test.ts", "a slow Graph cannot hold posting"],
  // --- the process lock ---
  ["ML01-lock-own-pid-leftover", "src/journal.ts", "if (pid === process.pid) return held.has(key);", "if (pid === process.pid) return true;", "test/journal.test.ts", "a lock left by our own pid"],
  ["ML02-lock-held-by-us", "src/journal.ts", "if (pid === process.pid) return held.has(key);", "if (pid === process.pid) return false;", "test/journal.test.ts", "a lock left by our own pid"],
  ["ML03-lock-other-host-fresh", "src/journal.ts", "if (holderHost !== host) return Date.now() - statSync(path).mtimeMs < LOCK_STALE_MS;", "if (holderHost !== host) return false;", "test/journal.test.ts", "a holder on another host is live"],
  ["ML04-lock-heartbeat", "src/journal.ts", "if (readFileSync(path, \"utf8\") === mine) utimesSync(path, now, now);", "", "test/journal.test.ts", "mtime is kept fresh"],
];

function sha(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function srcTree() {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out[p] = sha(p);
    }
  };
  walk(join(ROOT, "src"));
  return out;
}

function runTests(file) {
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], {
    cwd: ROOT, encoding: "utf8", env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" }, timeout: 120_000,
  });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  // top-level TAP result lines: "ok 3 - name" / "not ok 3 - name"
  const failed = [];
  let okCount = 0;
  for (const line of out.split("\n")) {
    const m = /^(not ok|ok) \d+ - (.*)$/u.exec(line);
    if (!m) continue;
    if (m[1] === "not ok") failed.push(m[2]);
    else okCount++;
  }
  return { failed, okCount, status: r.status, raw: out };
}

const pick = process.argv.slice(2);
const list = pick.length ? MUTANTS.filter(([id]) => pick.some((p) => id.startsWith(p))) : MUTANTS;
const before = srcTree();
const rows = [];
let bad = 0;

// Baseline: every test file used must be green and must report results.
const files = [...new Set(list.map((m) => m[4]))];
for (const f of files) {
  const b = runTests(f);
  if (b.failed.length || b.okCount === 0) {
    console.error(`baseline ${f} is not green (${b.okCount} ok, failed: ${b.failed.join(" | ")})`);
    process.exit(2);
  }
}

for (const [id, file, find, replace, testFile, killer] of list) {
  const path = join(ROOT, file);
  const orig = readFileSync(path, "utf8");
  const n = orig.split(find).length - 1;
  if (n !== 1) {
    rows.push([id, "HARNESS-ERROR", `pattern occurs ${n} times in ${file}`]);
    bad++;
    continue;
  }
  let res;
  try {
    writeFileSync(path, orig.replace(find, replace));
    res = runTests(testFile);
  } finally {
    writeFileSync(path, orig);
  }
  if (sha(path) !== createHash("sha256").update(orig).digest("hex")) {
    console.error(`RESTORE FAILED for ${file}`);
    process.exit(3);
  }
  if (killer === null) {
    const ok = res.failed.length === 0 && res.okCount > 0;
    rows.push([id, ok ? "SURVIVED (control: expected)" : "KILLED (control: UNEXPECTED)", res.failed.join(" | ")]);
    if (!ok) bad++;
    continue;
  }
  const byNamed = res.failed.filter((t) => t.includes(killer));
  if (byNamed.length) {
    const others = res.failed.length - byNamed.length;
    rows.push([id, "KILLED", `by "${byNamed[0]}"${others ? ` (+${others} other)` : ""}`]);
  } else {
    rows.push([id, res.failed.length ? "KILLED-BY-OTHER" : "SURVIVED", res.failed.join(" | ") || `${res.okCount} ok`]);
    bad++;
  }
}

const after = srcTree();
for (const [p, h] of Object.entries(before)) {
  if (after[p] !== h) {
    console.error(`source tree changed: ${p}`);
    process.exit(3);
  }
}

const w = Math.max(...rows.map((r) => r[0].length));
for (const [id, verdict, why] of rows) console.log(`${id.padEnd(w)}  ${verdict.padEnd(28)}  ${why}`);
console.log(`\n${rows.length} mutants, ${bad} problem(s); source tree verified unchanged`);
process.exit(bad ? 1 : 0);
