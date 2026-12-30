import { request } from "node:http";
import type { Express } from "express";

// Superagent serializes Buffers when Content-Type is application/json.
// Use a real HTTP connection to exercise raw gzip and oversized byte streams.
export async function rawPost(app: Express, data: Buffer, headers: Record<string, string> = {}) {
  const server = app.listen(0, "127.0.0.1");
  try {
    return await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      if (!server.listening) server.once("listening", send);
      else send();
      function send() {
        const address = server.address();
        if (address === null || typeof address === "string") { reject(new Error("Missing test address")); return; }
        const req = request({
          hostname: "127.0.0.1", port: address.port, path: "/ingest", method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": String(data.length), ...headers },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
            catch (error) { reject(error); }
          });
          res.on("error", reject);
        });
        req.on("error", reject);
        req.end(data);
      }
      server.on("error", reject);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
