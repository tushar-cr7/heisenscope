import type { z } from "zod";
import { readErrorSchema } from "@heisenscope/shared/dashboard";
import { manageErrorSchema, operatorResponseSchema, type ManageErrorCode } from "@heisenscope/shared/quarantine";

export type FailureKind = "unauthorized" | "not_found" | "invalid" | "rate_limited" | "unavailable" | "incompatible";

export class ApiError extends Error {
  /** `unavailable` and `rate_limited` may pass by themselves. The others will not. */
  constructor(readonly kind: FailureKind, readonly retryAfterMs = 0) {
    super(kind);
  }
  get retryable() { return this.kind === "unavailable" || this.kind === "rate_limited"; }
}

/** One kind of answer. `matches` ties an answer to the request, so that one for another
 * repository, branch or test is never shown. */
export interface Resource<T> {
  schema: z.ZodType<T>;
  matches: (data: T, request: { path: string; query: URLSearchParams; repositoryId: string | undefined }) => boolean;
  /** Milliseconds until the answer should be asked for again. */
  interval: (data: T) => number;
}

/** An idle host can take most of a minute to start. */
export const TIMEOUT_MS = 60_000;

const kinds = {
  INVALID_REQUEST: "invalid", INVALID_CURSOR: "invalid", UNAUTHORIZED: "unauthorized", NOT_FOUND: "not_found",
  RATE_LIMITED: "rate_limited", INTERNAL_ERROR: "unavailable", UNAVAILABLE: "unavailable",
} as const;

async function failure(response: Response): Promise<ApiError> {
  const body = readErrorSchema.safeParse(await response.json().catch(() => undefined));
  const seconds = Number(response.headers.get("Retry-After"));
  const retryAfterMs = seconds > 0 ? seconds * 1000 : 0;
  if (body.success) return new ApiError(kinds[body.data.code], retryAfterMs);
  // A proxy or a starting host answers without our body.
  return new ApiError(response.status >= 500 ? "unavailable" : response.status === 401 ? "unauthorized" : "incompatible", retryAfterMs);
}

/** Reads one repository with one credential. The credential lives in this closure and nowhere else:
 * not in component state, storage, an address or a message. */
export class Reader {
  readonly read: <T>(address: string, resource: Resource<T>, signal: AbortSignal) => Promise<T>;

  constructor(baseUrl: string, token: string, readonly repositoryId?: string, onUnauthorized?: () => void) {
    this.read = async (address, resource, signal) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      const timer = setTimeout(abort, TIMEOUT_MS);
      try {
        const response = await fetch(baseUrl + address, {
          headers: { Authorization: `Bearer ${token}` }, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal,
        });
        if (!response.ok) throw await failure(response);
        const [path = "", query] = address.split("?");
        const body = resource.schema.safeParse(await response.json());
        if (!body.success || !resource.matches(body.data, { path, query: new URLSearchParams(query), repositoryId })) throw new ApiError("incompatible");
        return body.data;
      } catch (error) {
        const known = error instanceof ApiError ? error : new ApiError("unavailable");
        if (known.kind === "unauthorized" && !signal.aborted) onUnauthorized?.();
        throw known;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    };
  }
}

/** `NO_ANSWER`: the request may or may not have taken effect. */
export class ManageFailure extends Error {
  constructor(readonly code: ManageErrorCode | "INCOMPATIBLE" | "NO_ANSWER") { super(code); }
}

/** An unlocked management token. Like a read token it lives in a closure, and a reload forgets it. */
export interface Operator {
  readonly name: string;
  /** `matches` ties the answer to the request, as for reading. */
  send: <T>(address: string, body: object, schema: z.ZodType<T>, matches: (data: T) => boolean) => Promise<T>;
}

export async function unlock(baseUrl: string, token: string, repositoryId: string, signal: AbortSignal): Promise<Operator> {
  async function call<T>(address: string, init: RequestInit, schema: z.ZodType<T>, matches: (data: T) => boolean): Promise<T> {
    let response: Response, body: unknown;
    try {
      response = await fetch(baseUrl + address, { signal: AbortSignal.timeout(TIMEOUT_MS), ...init, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
        headers: { Authorization: `Bearer ${token}`, ...(init.body !== undefined && { "Content-Type": "application/json" }) } });
      body = await response.json();
    } catch { throw new ManageFailure("NO_ANSWER"); }
    if (!response.ok) {
      const error = manageErrorSchema.safeParse(body);
      throw new ManageFailure(error.success ? error.data.code : "INCOMPATIBLE");
    }
    const data = schema.safeParse(body);
    if (!data.success || !matches(data.data)) throw new ManageFailure("INCOMPATIBLE");
    return data.data;
  }
  const { operator } = await call("/v1/operator", { signal }, operatorResponseSchema, data => data.repositoryId === repositoryId);
  return { name: operator, send: (address, body, schema, matches) => call(address, { method: "POST", body: JSON.stringify(body) }, schema, matches) };
}
