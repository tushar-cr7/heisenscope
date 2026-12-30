import { createServer } from "node:http";

interface HealthOptions {
  host: string;
  port: number;
  read: () => { ready: boolean; reasons: string[] };
}

/** Lets a hosting platform ask the worker, which serves nothing else. `/health` answers while the
 * process runs. `/ready` says whether it can score. */
export async function startHealthServer({ host, port, read }: HealthOptions) {
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, (req, res) => {
    const answer = (status: number, body: object) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/health") return answer(200, { status: "ok", service: "heisenscope-worker" });
    if (req.method !== "GET" || req.url !== "/ready") return answer(404, { error: "Not found" });
    const { ready, reasons } = read();
    answer(ready ? 200 : 503, { status: ready ? "ready" : "not_ready", reasons });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : port,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
