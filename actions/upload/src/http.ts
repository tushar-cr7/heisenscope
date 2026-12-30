import { setTimeout as delay } from "node:timers/promises";
import { ActionProblem } from "./problem.js";

const errorCodes = new Set([
  "INVALID_JSON", "INVALID_REQUEST", "MALFORMED_XML", "INVALID_REPORT", "MISSING_TEST_FILE",
  "INVALID_TEST_PATH", "EMPTY_REPORT", "DUPLICATE_TEST_IDENTITY", "UNAUTHORIZED",
  "REPOSITORY_MISMATCH", "UPLOAD_CONFLICT", "PAYLOAD_TOO_LARGE", "REPORT_LIMIT_EXCEEDED",
  "UNSUPPORTED_MEDIA_TYPE", "RATE_LIMITED", "BODY_TIMEOUT", "INTERNAL_ERROR", "DATABASE_ERROR",
  "UNAVAILABLE", "STORAGE_LIMIT", "REPOSITORY_STORAGE_LIMIT",
]);

export type UploadResult = { status: "stored" | "duplicate"; uploadId: string; evidence: "complete" | "partial" };
export interface UploadOptions {
  endpoint: URL;
  token: string;
  body: Buffer;
  gzip: boolean;
  signal: AbortSignal;
}

export interface RetryOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
  timeoutMs?: number;
  maxAttempts?: number;
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const buffers: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 65_536) {
        await reader.cancel();
        return {};
      }
      buffers.push(value);
    }
    const value: unknown = JSON.parse(Buffer.concat(buffers).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  } finally {
    reader.releaseLock();
  }
}

export function retryAfter(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

export async function upload(options: UploadOptions, retry: RetryOptions = {}): Promise<UploadResult> {
  const fetcher = retry.fetch ?? fetch;
  const sleep = retry.sleep ?? (async (ms, signal) => { await delay(ms, undefined, { signal }); });
  const attempts = retry.maxAttempts ?? 4;
  const now = retry.now ?? Date.now;
  const random = retry.random ?? Math.random;
  let code = "NETWORK_ERROR";
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (options.signal.aborted) throw new ActionProblem("CANCELLED", true);
    const timeout = AbortSignal.timeout(retry.timeoutMs ?? 15_000);
    let wait = 0;
    try {
      const res = await fetcher(options.endpoint, {
        method: "POST",
        headers: { "Authorization": "Bearer " + options.token, "Content-Type": "application/json",
          ...(options.gzip && { "Content-Encoding": "gzip" }) },
        body: new Uint8Array(options.body),
        redirect: "manual",
        signal: AbortSignal.any([options.signal, timeout]),
      });
      const data = await responseJson(res);
      if (options.signal.aborted) throw new ActionProblem("CANCELLED", true);
      if (timeout.aborted) throw new ActionProblem("REQUEST_TIMEOUT");
      const status = res.status === 201 ? "stored" : res.status === 200 ? "duplicate" : undefined;
      if (status) {
        if (data.status === status && typeof data.uploadId === "string" && /^[a-f0-9]{24}$/.test(data.uploadId) &&
          (data.evidence === "complete" || data.evidence === "partial")) {
          return { status, uploadId: data.uploadId, evidence: data.evidence };
        }
        code = "INVALID_RESPONSE"; // The server may already have accepted the same payload.
      } else {
        code = typeof data.code === "string" && errorCodes.has(data.code) ? data.code : "HTTP_" + res.status;
        const transient = [408, 429, 500, 502, 503, 504].includes(res.status) && code !== "DATABASE_ERROR";
        if (!transient) throw new ActionProblem(code);
        wait = retryAfter(res.headers.get("Retry-After"), now());
      }
    } catch (error) {
      if (options.signal.aborted) throw new ActionProblem("CANCELLED", true);
      if (timeout.aborted) code = "REQUEST_TIMEOUT";
      else if (error instanceof ActionProblem) throw error;
      else code = "NETWORK_ERROR";
    }
    if (attempt + 1 === attempts || wait > 30_000) break;
    wait = Math.max(wait, Math.floor(random() * Math.min(30_000, 1000 * 2 ** attempt)));
    try { await sleep(wait, options.signal); }
    catch { throw new ActionProblem(options.signal.aborted ? "CANCELLED" : "NETWORK_ERROR", options.signal.aborted); }
  }
  throw new ActionProblem(code);
}
