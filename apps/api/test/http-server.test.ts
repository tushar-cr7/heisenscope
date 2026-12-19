import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHttpServer } from "../src/http-server.js";

const host = "127.0.0.1";

afterEach(() => vi.restoreAllMocks());

describe("HTTP server lifecycle", () => {
  it("does not report listening when the port is occupied and closes resources", async () => {
    const blocker = createServer();
    blocker.listen(0, host);
    await once(blocker, "listening");
    const port = (blocker.address() as AddressInfo).port;
    const closeResources = vi.fn().mockResolvedValue(undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await expect(startHttpServer((_req, res) => res.end(), {
        host, port, closeResources,
      })).rejects.toThrow("API server failed to listen.");
      expect(log).not.toHaveBeenCalled();
      expect(closeResources).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("drains an in-flight request before closing resources, and shuts down only once", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const closeResources = vi.fn().mockResolvedValue(undefined);
    let finishResponse: (() => void) | undefined;

    const runtime = await startHttpServer((_req, res) => {
      finishResponse = () => {
        if (!res.writableEnded) res.end("ok");
      };
    }, { host, port: 0, closeResources });

    try {
      const port = (runtime.server.address() as AddressInfo).port;
      expect(runtime.server.listening).toBe(true);
      expect(log).toHaveBeenCalledExactlyOnceWith(`Heisenscope API listening on port ${port}`);

      const response = fetch(`http://${host}:${port}`, { headers: { Connection: "close" } });
      await vi.waitFor(() => expect(finishResponse).toBeTypeOf("function"));

      const shutdown = runtime.shutdown();
      expect(runtime.shutdown()).toBe(shutdown);
      expect(closeResources).not.toHaveBeenCalled();
      finishResponse?.();

      expect(await (await response).text()).toBe("ok");
      await shutdown;
      expect(runtime.server.listening).toBe(false);
      expect(closeResources).toHaveBeenCalledOnce();
    } finally {
      finishResponse?.();
      await runtime.shutdown();
    }
  });
});
