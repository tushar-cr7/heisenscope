import type { ScoringDispatcher, ScoringJob } from "../src/scoring/jobs.js";
import { jobId } from "../src/scoring/jobs.js";

/** Queue double for tests that need exact control of delivery. It copies the BullMQ behaviour the
 * worker relies on: IDs are unique while queued or active, and finished jobs are forgotten.
 * queue.integration.test.ts checks the same behaviour against a real Redis. */
export class MemoryQueue implements ScoringDispatcher {
  readonly jobs = new Map<string, { job: ScoringJob; delayMs: number }>();
  readonly history: string[] = [];
  down = false;

  async prepare() {
    if (this.down) throw Object.assign(new Error("queue is down"), { code: "QUEUE_UNAVAILABLE" });
  }

  async dispatch(job: ScoringJob, retry?: { attempt: number; delayMs: number }) {
    await this.prepare();
    const id = jobId(job, retry?.attempt);
    if (this.jobs.has(id)) return;
    this.jobs.set(id, { job, delayMs: retry?.delayMs ?? 0 });
    this.history.push(id);
  }

  lose() { this.jobs.clear(); }

  /** Run every job that is due, including those added meanwhile. Failures end the job. */
  async drain(process: (job: ScoringJob) => Promise<unknown>, includeDelayed = false) {
    const results: unknown[] = [];
    for (;;) {
      const next = [...this.jobs].find(([, entry]) => includeDelayed || entry.delayMs === 0);
      if (!next) return results;
      results.push(await process(next[1].job).catch((error: unknown) => error));
      this.jobs.delete(next[0]);
    }
  }
}
