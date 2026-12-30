import type { Db } from "mongodb";
import { IngestError } from "./errors.js";
import { STORAGE_LIMIT_BYTES } from "../db/collections.js";

export { STORAGE_LIMIT_BYTES } from "../db/collections.js";
const STORAGE_CACHE_MS = 30_000;
// These intervals never leave the process, so they use its monotonic clock. A corrected system
// clock can neither extend a rate limit nor keep an old storage reading.
const WINDOW_MS = 5 * 60_000;
const NEGATIVE_TOKEN_TTL_MS = 30_000;
const NEGATIVE_TOKEN_CAPACITY = 2048;
const AUTH_SPACING_MS = 20;
const MAX_WAITING = 32;
const stageCapacity = { authentication: 8, body: 8, processing: 4 } as const;

export class StorageGuard {
  private reading: { bytes: number; until: number } | undefined;
  private pending: Promise<number> | undefined;

  constructor(private readonly db: Db) {}

  async check(estimatedBytes = 0): Promise<void> {
    if (!this.reading || this.reading.until <= performance.now()) {
      this.pending ??= this.read().finally(() => { this.pending = undefined; });
      await this.pending;
    }
    if (!this.reading) throw new IngestError("UNAVAILABLE", undefined, 5);
    if (this.reading.bytes + estimatedBytes >= STORAGE_LIMIT_BYTES) throw new IngestError("STORAGE_LIMIT");
    // Reserve the estimated write footprint until the next database reading.
    // Failed cross-collection writes may still have created registry entries.
    this.reading.bytes += estimatedBytes;
  }

  private async read(): Promise<number> {
    const stats = await this.db.command({ dbStats: 1, scale: 1, maxTimeMS: 10_000 });
    if (typeof stats.dataSize !== "number" || typeof stats.indexSize !== "number" ||
      !Number.isFinite(stats.dataSize + stats.indexSize) || stats.dataSize < 0 || stats.indexSize < 0) {
      throw new IngestError("DATABASE_ERROR");
    }
    const bytes = stats.dataSize + stats.indexSize;
    this.reading = { bytes, until: performance.now() + STORAGE_CACHE_MS };
    return bytes;
  }
}

interface Window { count: number; until: number }

export class IngestLimits {
  private readonly active = { authentication: 0, body: 0, processing: 0 };
  private readonly unknownTokens = new Map<string, number>();
  private nextAuthStart = 0;
  private waiting = 0;
  private readonly uploads = new Map<string, Window>();

  constructor(readonly bodyTimeoutMs = 30_000, private readonly requestsPerWindow = 300) {}

  acquire(stage: keyof typeof stageCapacity): (() => void) | undefined {
    if (this.active[stage] >= stageCapacity[stage]) return undefined;
    this.active[stage]++;
    return () => { this.active[stage]--; };
  }

  /** Wait a moment for a slot instead of refusing at once. Undefined if none became free, too many
   * others wait already, or the client left. */
  async acquireWithin(stage: keyof typeof stageCapacity, waitMs: number, gone: () => boolean): Promise<(() => void) | undefined> {
    const free = this.acquire(stage);
    if (free || waitMs <= 0 || this.waiting >= MAX_WAITING) return free;
    this.waiting++;
    try {
      for (const deadline = performance.now() + waitMs; performance.now() < deadline && !gone();) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        const release = this.acquire(stage);
        if (release) return release;
      }
      return undefined;
    } finally { this.waiting--; }
  }

  // A bounded queue of authentication slots also bounds this delay. Pacing
  // limits DB lookups without a failure quota that can lock out valid tokens.
  async waitForAuthenticationTurn(): Promise<void> {
    const now = performance.now();
    const start = Math.max(now, this.nextAuthStart);
    this.nextAuthStart = start + AUTH_SPACING_MS;
    if (start > now) await new Promise<void>((resolve) => setTimeout(resolve, start - now));
  }

  isUnknownToken(hash: string, now = performance.now()): boolean {
    const until = this.unknownTokens.get(hash);
    if (until === undefined) return false;
    if (until > now) return true;
    this.unknownTokens.delete(hash);
    return false;
  }

  rememberUnknownToken(hash: string, now = performance.now()): void {
    this.unknownTokens.delete(hash);
    if (this.unknownTokens.size >= NEGATIVE_TOKEN_CAPACITY) {
      const oldest = this.unknownTokens.keys().next().value;
      if (oldest !== undefined) this.unknownTokens.delete(oldest);
    }
    this.unknownTokens.set(hash, now + NEGATIVE_TOKEN_TTL_MS);
  }

  checkUpload(repoId: string, now = performance.now()): void {
    for (const [id, window] of this.uploads) if (window.until <= now) this.uploads.delete(id);
    const window = this.uploads.get(repoId) ?? { count: 0, until: now + WINDOW_MS };
    if (window.count >= this.requestsPerWindow) throw new IngestError("RATE_LIMITED", undefined, Math.ceil((window.until - now) / 1000));
    window.count++;
    this.uploads.set(repoId, window);
  }
}
