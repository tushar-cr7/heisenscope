import { describe, expect, it, vi } from "vitest";
import { retryAfter, upload } from "../src/http.js";

const token = "hsc_" + "A".repeat(43);
const body = Buffer.from('{"data":"unchanged"}');
const endpoint = new URL("https://api.example.invalid/ingest");
const success = (status: 200 | 201) => new Response(JSON.stringify({
  status: status === 200 ? "duplicate" : "stored", uploadId: "a".repeat(24), evidence: "complete",
}), { status });
const makeOptions = () => ({ endpoint, token, body, gzip: true, signal: new AbortController().signal });

describe("resilient upload", () => {
  it("uses authenticated exact bytes on retry, with Retry-After and jitter", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('{"code":"RATE_LIMITED"}', { status: 429, headers: { "Retry-After": "2" } }))
      .mockRejectedValueOnce(new Error("network Bearer " + token))
      .mockResolvedValueOnce(success(200));
    const sleep = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(async () => {});
    expect(await upload(makeOptions(), { fetch, sleep, random: () => 0.5 })).toEqual({
      status: "duplicate", uploadId: "a".repeat(24), evidence: "complete",
    });
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([2000, 1000]);
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toEqual(endpoint);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      expect(new Headers(init?.headers).get("content-encoding")).toBe("gzip");
      expect(init?.redirect).toBe("manual");
      expect(Buffer.from(init!.body as Uint8Array)).toEqual(body);
    }
  });
  it("supports HTTP-date Retry-After", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(retryAfter("Thu, 01 Jan 2026 00:00:04 GMT", now)).toBe(4000);
    expect(retryAfter("garbage", now)).toBe(0);
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 503, headers: { "Retry-After": "Thu, 01 Jan 2026 00:00:04 GMT" } }))
      .mockResolvedValueOnce(success(201));
    const sleep = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(async () => {});
    await upload(makeOptions(), { fetch, sleep, now: () => now });
    expect(sleep.mock.calls[0]?.[0]).toBe(4000);
  });
  it("stops if Retry-After is longer than the action retry budget", async () => {
    const fetch = vi.fn(async () => new Response('{"code":"UNAVAILABLE"}', { status: 503, headers: { "Retry-After": "3600" } }));
    const sleep = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(async () => {});
    await expect(upload(makeOptions(), { fetch, sleep })).rejects.toThrow("UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
  it.each([[400, "INVALID_REQUEST"], [401, "UNAUTHORIZED"], [403, "REPOSITORY_MISMATCH"], [409, "UPLOAD_CONFLICT"],
    [413, "PAYLOAD_TOO_LARGE"], [415, "UNSUPPORTED_MEDIA_TYPE"], [500, "DATABASE_ERROR"], [507, "REPOSITORY_STORAGE_LIMIT"],
    [507, "STORAGE_LIMIT"], [302, "HTTP_302"]])("does not retry permanent HTTP %s %s", async (status, code) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ code }), { status: Number(status), headers: { Location: "https://attacker.invalid" } }));
    await expect(upload(makeOptions(), { fetch })).rejects.toThrow(String(code));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([408, 500, 502, 503, 504])("retries transient HTTP %s", async (status) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("{}", { status }))
      .mockResolvedValueOnce(success(201));
    expect((await upload(makeOptions(), { fetch, sleep: async () => {} })).status).toBe("stored");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("retries malformed success responses safely", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ uploadId: token, status: "stored" }), { status: 201 }))
      .mockResolvedValueOnce(success(200));
    expect((await upload(makeOptions(), { fetch, sleep: async () => {} })).status).toBe("duplicate");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("bounds request timeouts and retries", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("untrusted token " + token)), { once: true });
    }));
    const sleep = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(async () => {});
    await expect(upload(makeOptions(), { fetch, sleep, maxAttempts: 2, timeoutMs: 10 })).rejects.toThrow("REQUEST_TIMEOUT");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("stops immediately when cancelled in flight", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      controller.abort();
      expect(init?.signal?.aborted).toBe(true);
      throw new Error("cancelled");
    });
    await expect(upload({ ...makeOptions(), signal: controller.signal }, { fetch })).rejects.toMatchObject({ code: "CANCELLED", skipped: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("stops if cancelled during backoff", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => new Response("{}", { status: 503 }));
    const sleep = vi.fn(async () => { controller.abort(); });
    await expect(upload({ ...makeOptions(), signal: controller.signal }, { fetch, sleep })).rejects.toMatchObject({ code: "CANCELLED" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

