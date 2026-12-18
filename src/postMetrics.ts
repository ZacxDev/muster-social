// The post-metric reads loop: claim the reads muster has due for this
// plugin's posts, read each from its venue, and answer. It runs beside
// posting and never stops it: every error is caught and logged here, and a
// muster that does not offer post metrics (404) or has not granted the
// post_metrics capability (403) is logged once and asked again later.

import { MusterError, type PostMetricAnswer, type PostMetricRead } from "./muster/client.ts";
import type { MetricOutcome } from "./sites/metaMetrics.ts";

export interface PostMetricsDeps {
  claim: (limit: number) => Promise<PostMetricRead[]>;
  answer: (readId: number, a: PostMetricAnswer) => Promise<unknown>;
  read: (r: PostMetricRead) => Promise<MetricOutcome>;
  now: () => number;
  log: (msg: string) => void;
  /** Between two claims. Default 5 minutes. */
  intervalMs?: number;
  /** Reads per claim (1-20). Default 10. */
  limit?: number;
  /** After a 403/404 on the claim route. Default 30 minutes. */
  offBackoffMs?: number;
  /** A pass's wall-time budget: no new read starts once it is spent (the
   * rest stay leased, lapse, and muster hands them out again). Default 20 s.
   * So a slow or hung Graph API delays posting by at most this plus one
   * read's own request timeouts. */
  passBudgetMs?: number;
  /** Checked between reads: true stops the pass (the daemon is stopping). */
  shouldYield?: () => boolean;
}

export const METRICS_PASS_BUDGET_MS = 20_000;

export const DEFAULT_METRICS_INTERVAL_MS = 5 * 60_000;
export const METRICS_OFF_BACKOFF_MS = 30 * 60_000;

export class PostMetricsLoop {
  private readonly d: PostMetricsDeps;
  private nextAt = Number.NEGATIVE_INFINITY;
  private offLogged = false;

  constructor(d: PostMetricsDeps) {
    this.d = d;
  }

  /** One claim and its answers when due; a no-op otherwise. Never throws.
   * The next pass is due an interval after THIS one ENDS. */
  async runOnce(): Promise<void> {
    const now = this.d.now();
    if (now < this.nextAt) return;
    try {
      await this.pass(now);
    } finally {
      if (this.nextAt <= this.d.now()) this.nextAt = this.d.now() + (this.d.intervalMs ?? DEFAULT_METRICS_INTERVAL_MS);
    }
  }

  private async pass(now: number): Promise<void> {
    let reads: PostMetricRead[];
    try {
      reads = await this.d.claim(this.d.limit ?? 10);
    } catch (e) {
      if (e instanceof MusterError && (e.kind === "capability" || e.kind === "not_found")) {
        if (!this.offLogged) {
          this.d.log(`post metrics: muster answered ${e.status} (${e.kind === "capability" ? "the post_metrics capability is not granted" : "this muster has no post metrics"}); asking again every ${Math.round((this.d.offBackoffMs ?? METRICS_OFF_BACKOFF_MS) / 60_000)} min`);
          this.offLogged = true;
        }
        this.nextAt = now + (this.d.offBackoffMs ?? METRICS_OFF_BACKOFF_MS);
        return;
      }
      this.d.log(`post metrics: claim failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.offLogged = false;
    const budget = this.d.passBudgetMs ?? METRICS_PASS_BUDGET_MS;
    for (const [i, r] of reads.entries()) {
      if (i > 0 && (this.d.shouldYield?.() || this.d.now() - now >= budget)) {
        this.d.log(`post metrics: pass ${this.d.shouldYield?.() ? "stopped" : `over its ${Math.round(budget / 1000)}s budget`}; ${reads.length - i} read(s) left to lapse and be handed out again`);
        return;
      }
      let out: MetricOutcome;
      try {
        out = await this.d.read(r);
      } catch (e) {
        out = { action: "retry", detail: e instanceof Error ? e.message : String(e) };
      }
      if (out.action === "retry") {
        this.d.log(`post metrics: read ${r.read_id} (${r.venue} ${r.offset}) not answered, left for muster to hand out again: ${out.detail}`);
        continue;
      }
      const a: PostMetricAnswer = out.status === "measured"
        ? { status: "measured", observed_at: out.observedAt, counters: out.counters, source: out.source, ...(out.detail ? { detail: out.detail } : {}) }
        : { status: "unavailable", detail: out.detail, ...(out.source ? { source: out.source } : {}) };
      try {
        await this.d.answer(r.read_id, a);
        this.d.log(`post metrics: read ${r.read_id} (${r.venue} ${r.offset}) ${a.status}${a.counters ? ` ${JSON.stringify(a.counters)}` : `: ${a.detail ?? ""}`}`);
      } catch (e) {
        this.d.log(`post metrics: answer to read ${r.read_id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}
