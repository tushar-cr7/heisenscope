import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

export const evalRoot = fileURLToPath(new URL("..", import.meta.url));
export const at = (...parts: string[]) => path.join(evalRoot, ...parts);

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const hashFile = (file: string) => sha256(readFileSync(file));
export const readJson = <T>(file: string) => JSON.parse(readFileSync(file, "utf8")) as T;

export function writeText(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
export const writeJson = (file: string, value: unknown) => writeText(file, JSON.stringify(value, null, 2) + "\n");

/** Hashes in manifests cover the uncompressed text, so they do not depend on the zlib version. */
export function writeLines(file: string, rows: readonly unknown[]): string {
  const text = rows.map(row => JSON.stringify(row) + "\n").join("");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(text, { level: 9 }));
  return sha256(text);
}
export function readLines<T>(file: string): { rows: T[]; sha256: string } {
  const text = gunzipSync(readFileSync(file)).toString("utf8");
  return { rows: text.split("\n").filter(Boolean).map(line => JSON.parse(line) as T), sha256: sha256(text) };
}
