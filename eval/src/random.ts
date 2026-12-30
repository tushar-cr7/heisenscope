import { createHash } from "node:crypto";

/** sfc32 seeded from SHA-256 of a label. Every stream is named, so draws never depend on call order elsewhere. */
export function stream(label: string): () => number {
  const digest = createHash("sha256").update(label).digest();
  let a = digest.readInt32LE(0), b = digest.readInt32LE(4), c = digest.readInt32LE(8), d = digest.readInt32LE(12);
  function next() {
    const t = (a + b | 0) + d | 0;
    d = d + 1 | 0;
    a = b ^ b >>> 9;
    b = c + (c << 3) | 0;
    c = c << 21 | c >>> 11;
    c = c + t | 0;
    return (t >>> 0) / 0x1_0000_0000;
  }
  for (let i = 0; i < 16; i++) next();
  return next;
}

export function shuffle<T>(values: T[], random: () => number): T[] {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [values[i], values[j]] = [values[j]!, values[i]!];
  }
  return values;
}
