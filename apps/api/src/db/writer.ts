import { readlinkSync } from "node:fs";
import { hostname } from "node:os";
import type { ObjectId } from "mongodb";

/** Which process announced an upload, a purge or a reset. */
export interface Writer {
  machine: string;
  pid: number;
}

/** Process numbers mean something only within one of these. Linux on Windows shares the host name of
 * its host, and containers can share that of theirs, but neither shares its processes. */
function machine(): string {
  let processes = "";
  try { processes = readlinkSync("/proc/self/ns/pid"); } catch { /* Only Linux has them. */ }
  return [hostname(), process.platform, processes].join(" ").trim();
}

export const thisWriter: Writer = { machine: machine(), pid: process.pid };

const running = new Set<string>();

/** Remember that this process is working on `id`, until the returned function is called. */
export function track(id: ObjectId): () => void {
  const key = id.toHexString();
  running.add(key);
  return () => { running.delete(key); };
}

/** Whether whoever announced `id` could still write. Only its own end proves otherwise: a process can
 * be suspended for any length of time, so silence proves nothing. When in doubt the answer is yes. */
export function mayResume(id: ObjectId, writer: Partial<Writer>): boolean {
  if (writer.pid === undefined || writer.machine !== thisWriter.machine) return true;
  if (writer.pid === thisWriter.pid) return running.has(id.toHexString());
  try {
    process.kill(writer.pid, 0); // Sends nothing. It only asks whether the process exists.
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}
