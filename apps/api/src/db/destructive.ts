import type { Db, MongoClient } from "mongodb";

/** Whether purge, reset and the rebuild of a migration may run against anything but a database on this computer.
 *
 * HS-211B-R1 made them maintenance operations, but an independent review has not confirmed that yet.
 * Recovery also relies on this restriction: only on the computer of a process can another one tell
 * whether it still exists. This is a constant, not a setting, so that allowing them takes a reviewed change of code
 * and no operator can do it from a command line. */
export const DESTRUCTIVE_OPERATIONS_APPROVED: boolean = false;

export class DestructiveOperationError extends Error {
  readonly code = "DESTRUCTIVE_DISABLED";
  constructor() {
    super("Commands that delete stored data are disabled outside a local database until their fix is independently approved. Nothing was changed.");
    this.name = "DestructiveOperationError";
  }
}

const loopback = (host: string) => /^(?:localhost|127\.0\.0\.1|\[?::1\]?)(?::[0-9]+)?$/i.test(host);

/** Only the operator can know this. Releases before HS-211B-R1 and other programs announce nothing. */
export const WRITERS_STOPPED_REQUIRED = "First stop the API, every worker and every other program that writes to this database, above all those of an earlier release. " +
  "This command cannot see them. Then repeat it with --writers-stopped. Nothing was changed.";

/** The part that needs no connection: what the address and the environment say. */
export function assertLocalAddress(client: MongoClient, nodeEnv = process.env.NODE_ENV): void {
  const { hosts, srvHost } = client.options;
  if (DESTRUCTIVE_OPERATIONS_APPROVED) return;
  if (nodeEnv === "production" || srvHost || !hosts.length || !hosts.every(({ host }) => host !== undefined && loopback(host))) {
    throw new DestructiveOperationError();
  }
}

/** Also ask the server who it is. A tunnel makes a hosted database look local, but its members still
 * announce their own names, and a router does not say what is behind it. */
export async function assertDestructiveAllowed(db: Db): Promise<void> {
  if (DESTRUCTIVE_OPERATIONS_APPROVED) return;
  assertLocalAddress(db.client);
  const { hosts = [], passives = [], arbiters = [], me, msg } = await db.command({ hello: 1 }) as
    { hosts?: string[]; passives?: string[]; arbiters?: string[]; me?: string; msg?: string };
  if (msg === "isdbgrid" || ![...hosts, ...passives, ...arbiters, ...(me ? [me] : [])].every(loopback)) throw new DestructiveOperationError();
}
