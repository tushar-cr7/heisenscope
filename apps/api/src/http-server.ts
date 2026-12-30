import { createServer } from "node:http";
import type { RequestListener } from "node:http";

interface ServerOptions {
  host: string;
  port: number;
  closeResources: () => Promise<void>;
}

export async function startHttpServer(
  app: RequestListener,
  { host, port, closeResources }: ServerOptions,
) {
  const server = createServer({
    headersTimeout: 15_000, requestTimeout: 45_000, connectionsCheckingInterval: 1_000,
  }, app);
  let shutdownPromise: Promise<void> | undefined;

  function shutdown(): Promise<void> {
    shutdownPromise ??= (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      } finally {
        await closeResources();
      }
    })();
    return shutdownPromise;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  } catch {
    try {
      await shutdown();
    } catch {
      console.error("API resource cleanup failed.");
    }
    throw new Error("API server failed to listen.");
  }

  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  console.log(`Heisenscope API listening on port ${boundPort}`);
  return { server, shutdown };
}
