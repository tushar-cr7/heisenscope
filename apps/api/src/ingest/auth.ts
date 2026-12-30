import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Binary } from "mongodb";
import type { AccessToken } from "../db/collections.js";
import { IngestError } from "./errors.js";
import type { IngestLimits } from "./limits.js";

/** The prefix is part of the hashed value, so a token works only for the purpose it was issued for. */
export type TokenPrefix = "hsc_" | "hsr_" | "hsm_"; // upload, read, manage quarantines

export function hashAuthorization(header: string | undefined, prefix: TokenPrefix = "hsc_"): Binary | undefined {
  const token = /^Bearer (hs[crm]_[A-Za-z0-9_-]{43})$/i.exec(header ?? "")?.[1];
  return token?.startsWith(prefix) ? hashToken(token) : undefined;
}

function hashToken(token: string): Binary {
  return new Binary(createHash("sha256").update(token, "utf8").digest());
}

export function issueToken(now = new Date(), prefix: TokenPrefix = "hsc_"): { plaintext: string; record: AccessToken } {
  const plaintext = prefix + randomBytes(32).toString("base64url");
  return { plaintext, record: { id: randomUUID(), hash: hashToken(plaintext), createdAt: now } };
}

/** Look up a credential with bounded concurrency and pace, and remember unknown ones for a while.
 * Undefined if the client left in the meantime. */
export async function authenticateBounded<T>(hash: Binary | undefined, limits: IngestLimits,
  lookup: ((hash: Binary) => Promise<T | null>) | undefined, gone: () => boolean, waitMs = 0): Promise<T | undefined> {
  if (!hash) throw new IngestError("UNAUTHORIZED");
  const hashKey = Buffer.from(hash.value()).toString("hex");
  if (limits.isUnknownToken(hashKey)) throw new IngestError("UNAUTHORIZED");
  if (!lookup) throw new IngestError("UNAVAILABLE", undefined, 5);
  const release = await limits.acquireWithin("authentication", waitMs, gone);
  if (!release) throw new IngestError("UNAVAILABLE", undefined, 5);
  try {
    await limits.waitForAuthenticationTurn();
    if (gone()) return undefined;
    if (limits.isUnknownToken(hashKey)) throw new IngestError("UNAUTHORIZED");
    const found = await lookup(hash);
    if (!found) {
      limits.rememberUnknownToken(hashKey);
      throw new IngestError("UNAUTHORIZED");
    }
    return found;
  } finally { release(); }
}
