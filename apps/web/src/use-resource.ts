import { useCallback, useEffect, useState } from "react";
import { ApiError, type Reader, type Resource } from "./api-client";

interface Stored { reader: Reader; address: string; data: unknown; error: ApiError | null; overdue: boolean }

export interface Result<T> {
  /** Only ever the answer to this exact request. */
  data: T | null;
  error: ApiError | null;
  /** While the first answer to this request is on its way: the last one to another request with the
   * same credential. For keeping the layout in place only. The caller must check what it is about. */
  superseded: T | null;
  /** The data could not be confirmed recently, so its decisions may have been withdrawn. */
  unconfirmed: boolean;
  refresh: () => void;
}

/** Ask, and keep asking while the page is visible.
 *
 * An answer is stored with the reader and address it belongs to and is returned for those alone.
 * After a change of repository, branch, filter or test, `data` is therefore gone in the same render, and a late one is dropped. Nothing is kept for later: coming back means asking again. */
export function useResource<T>(reader: Reader | null, address: string | null, resource: Resource<T>): Result<T> {
  const [stored, setStored] = useState<Stored | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!reader || address === null) return;
    const controller = new AbortController(), { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false, failures = 0, wait = 0, finishedAt = 0;

    async function run() {
      busy = true;
      const started = performance.now();
      let next: { data: unknown; error: ApiError | null };
      try {
        const data = await reader!.read(address!, resource, signal);
        next = { data, error: null };
        failures = 0;
        // A slow answer means a large branch. Keep the load on the database at a tenth.
        wait = Math.max(resource.interval(data), 10 * (performance.now() - started));
      } catch (cause) {
        const error = cause instanceof ApiError ? cause : new ApiError("incompatible");
        next = { data: null, error };
        wait = error.retryable ? Math.max(error.retryAfterMs, Math.min(60_000, 5_000 * 2 ** failures++)) : Infinity;
      }
      if (signal.aborted) return;
      busy = false;
      finishedAt = performance.now();
      setStored(previous => ({
        reader: reader!, address: address!, overdue: false, error: next.error,
        // Keep the last answer through a temporary failure, marked as unconfirmed.
        data: next.error?.retryable && previous?.reader === reader && previous?.address === address ? previous.data : next.data,
      }));
      plan(wait);
    }
    function plan(delay: number) {
      clearTimeout(timer);
      if (!document.hidden && Number.isFinite(delay)) timer = setTimeout(() => void run(), delay);
    }
    function onVisibilityChange() {
      if (busy) return;
      const waited = performance.now() - finishedAt;
      // Back after a long pause: do not present the old answer as confirmed while asking again.
      if (!document.hidden && waited > 2 * wait) setStored(previous => previous && { ...previous, overdue: true });
      plan(Math.max(0, wait - waited));
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    void run();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [reader, address, resource, round]);

  const refresh = useCallback(() => setRound(previous => previous + 1), []);
  const own = stored && stored.reader === reader && stored.address === address ? stored : null;
  const data = (own?.data ?? null) as T | null;
  const superseded = (own || stored?.reader !== reader ? null : stored?.data ?? null) as T | null;
  return { data, superseded, error: own?.error ?? null, unconfirmed: data !== null && (own!.error !== null || own!.overdue), refresh };
}
