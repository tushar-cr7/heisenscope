import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueueDispatcher } from "../src/queue/dispatcher.js";
import { inspectQueue } from "../src/queue/inspect.js";
import { MAX_DISPATCH_WAIT_MS } from "../src/queue/names.js";
import { closedPort } from "./ports.js";

const job = { kind: "score", uploadId: "a".repeat(24) } as const;
const secret = "s3cret-password";

it("distinguishes an AUTH rejection event from a transport failure during inspection", async () => {
  const server = createServer(socket => {
    socket.on("error", () => {});
    socket.once("data", () => socket.write("-WRONGPASS synthetic rejection\r\n+OK\r\n+OK\r\n+OK\r\n"));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    expect(await inspectQueue(`redis://user:${secret}@127.0.0.1:${address.port}`)).toBe("denied");
    expect(await inspectQueue(`redis://127.0.0.1:${await closedPort()}`)).toBe("unreachable");
  } finally {
    server.close();
  }
});

// The real client and the real BullMQ against sockets that behave like a failed Redis.
describe("queue unavailable", () => {
  let dispatcher: QueueDispatcher;
  let server: Server | undefined;
  const log = vi.fn();
  const connect = (port: number) => { dispatcher = new QueueDispatcher(`redis://user:${secret}@127.0.0.1:${port}`, { log }); };
  afterEach(async () => {
    await dispatcher.close();
    server?.close();
    server = undefined;
    vi.clearAllMocks();
  });

  it("rejects a dispatch at once when nothing listens", async () => {
    connect(await closedPort());
    const started = performance.now();
    await expect(dispatcher.dispatch(job)).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("does not wait for a server that accepts connections and never answers", async () => {
    server = createServer(socket => { socket.on("error", () => {}); });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    connect(address && typeof address === "object" ? address.port : 0);
    await new Promise(resolve => setTimeout(resolve, 50));
    const started = performance.now();
    await expect(dispatcher.dispatch(job)).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("gives a connecting queue a bounded moment to become reachable", async () => {
    connect(await closedPort());
    const started = performance.now();
    await expect(dispatcher.prepare()).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    expect(performance.now() - started).toBeLessThan(MAX_DISPATCH_WAIT_MS + 1_000);
  });

  it("logs an outage once, without the connection string", async () => {
    connect(await closedPort());
    await expect(dispatcher.prepare()).rejects.toThrow();
    expect(log.mock.calls.filter(([, event]) => event === "queue.unavailable")).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  });

  it("closes promptly during an outage and refuses further work", async () => {
    connect(await closedPort());
    const started = performance.now();
    await dispatcher.close();
    await dispatcher.close();
    expect(performance.now() - started).toBeLessThan(500);
    await expect(dispatcher.dispatch(job)).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
  });
});
