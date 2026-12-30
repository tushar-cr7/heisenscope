import { createServer, type Socket } from "node:net";

export type Reply = string | number | null | Error;

function encode(reply: Reply): string {
  if (reply === null) return "$-1\r\n";
  if (reply instanceof Error) return `-${reply.message}\r\n`;
  return typeof reply === "number" ? `:${reply}\r\n` : `$${Buffer.byteLength(reply)}\r\n${reply}\r\n`;
}

/** Speaks just enough of the Redis protocol to record commands and answer them. It stores nothing,
 * so it shows what a client sends and how it takes the answer, not what Redis would do. */
export async function fakeRedis(answer: (args: string[]) => Reply) {
  const commands: string[][] = [], sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      for (let match; (match = /^\*(\d+)\r\n/.exec(buffer));) {
        const parts = buffer.slice(match[0].length).split("\r\n"), size = 2 * Number(match[1]);
        if (parts.length <= size) return; // The rest is still on its way.
        const args = parts.slice(0, size).filter((_, i) => i % 2 === 1);
        buffer = parts.slice(size).join("\r\n");
        commands.push(args);
        socket.write(encode(answer(args)));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return {
    url: `redis://127.0.0.1:${address.port}`, commands,
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}
