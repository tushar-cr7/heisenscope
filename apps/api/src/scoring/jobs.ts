import { z } from "zod";

const hex = (length: number) => z.string().regex(new RegExp(`^[a-f0-9]{${length}}$`));

/** Jobs carry identifiers only. Everything else is read from MongoDB when the job runs. */
export const scoringJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("score"), uploadId: hex(24) }),
  z.strictObject({ kind: z.literal("refresh"), repoId: hex(24), seriesId: hex(32) }),
]);
export type ScoringJob = z.infer<typeof scoringJobSchema>;

export interface ScoringDispatcher {
  /** Reject quickly when the queue is unreachable, and restore any setting the queue has lost. */
  prepare(): Promise<void>;
  /** Adding a job that is already queued has no effect. `retry` names one delayed attempt. */
  dispatch(job: ScoringJob, retry?: { attempt: number; delayMs: number }): Promise<void>;
}

/** Stable while a job waits, so repeated dispatches collapse. Finished jobs are removed from the
 * queue, so an ID never blocks later work. Retries need their own IDs because the failing job
 * still holds the original one when its retry is scheduled. */
export function jobId(job: ScoringJob, attempt?: number): string {
  const id = job.kind === "score" ? `score-${job.uploadId}` : `refresh-${job.seriesId}`;
  return attempt === undefined ? id : `${id}-r${attempt}`;
}
