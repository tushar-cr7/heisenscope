import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { normalizeTestPath } from "@heisenscope/shared/junit";
import { ActionProblem } from "./problem.js";

const execute = promisify(execFile);
const safeChildVariables = /^(path|pathext|systemroot|windir|home|userprofile|tmp|temp|tmpdir|lang)$/i;

export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => safeChildVariables.test(key)));
}

function safeSegments(file: string): boolean {
  return file.split("/").every((part) => part && part !== "." && part !== ".." &&
    !/^\.git[. ]*$/i.test(part) && !/[\\:\p{Cc}\p{Cs}]/u.test(part) &&
    (process.platform !== "win32" || !/[. ]$/.test(part)));
}

export function reportPath(value: string): string {
  try {
    if (value.replaceAll("\\", "/").split("/").includes("..")) throw new Error();
    const normalized = normalizeTestPath(value);
    if (!safeSegments(normalized) || !normalized.toLowerCase().endsWith(".xml")) throw new Error();
    return normalized;
  } catch {
    throw new ActionProblem("INVALID_REPORT_PATH");
  }
}

export async function checkoutRoot(env: NodeJS.ProcessEnv): Promise<string> {
  try {
    if (!env.GITHUB_WORKSPACE || !path.isAbsolute(env.GITHUB_WORKSPACE)) throw new Error();
    const root = await realpath(env.GITHUB_WORKSPACE);
    if (!(await lstat(root)).isDirectory()) throw new Error();
    return root;
  } catch {
    throw new ActionProblem("INVALID_WORKSPACE");
  }
}

function contained(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== "" && safeSegments(relative.split(path.sep).join("/"));
}

/** Reject symlinks (including internal ones) and verify the opened file is the inspected regular file. */
export async function readCheckoutFile(root: string, file: string, maximum: number): Promise<Buffer> {
  if (!safeSegments(file)) throw new ActionProblem("INVALID_FILE_PATH");
  let candidate = root;
  for (const segment of file.split("/")) {
    candidate = path.join(candidate, segment);
    if ((await lstat(candidate)).isSymbolicLink()) throw new ActionProblem("INVALID_FILE_PATH");
  }
  const physical = await realpath(candidate);
  if (!contained(root, physical)) throw new ActionProblem("INVALID_FILE_PATH");
  const before = await lstat(candidate);
  if (!before.isFile()) throw new ActionProblem("INVALID_FILE_PATH");
  if (before.size > maximum) throw new ActionProblem("FILE_TOO_LARGE");
  const handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino ||
      current.size !== before.size || await realpath(candidate) !== physical) throw new ActionProblem("INVALID_FILE_PATH");
    const buffer = Buffer.alloc(current.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== current.size || after.size !== current.size || after.mtimeMs !== current.mtimeMs) {
      throw new ActionProblem("FILE_CHANGED");
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function git(root: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, {
    cwd: root, env: childEnvironment(env), timeout: 5000, maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8", windowsHide: true,
  });
  return stdout;
}

export async function checkedOutCommit(root: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const top = (await git(root, env, ["rev-parse", "--show-toplevel"])).trim();
    if (await realpath(top) !== root) return undefined;
    const sha = (await git(root, env, ["rev-parse", "--verify", "HEAD"])).trim();
    if (/^[a-f0-9]{40}$/.test(sha)) return sha;
  } catch { /* Missing Git checkout means no reliable source evidence. */ }
}

export async function fileHashes(root: string, env: NodeJS.ProcessEnv, commit: string, files: string[]) {
  const requested = new Set(files);
  const entries = new Map<string, { rawPath: string; sha: string } | null>();
  try {
    const tree = await git(root, env, ["ls-tree", "-r", "-z", "--full-tree", commit]);
    for (const record of tree.split("\0")) {
      const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.*)$/s.exec(record);
      if (!match) continue;
      const rawPath = match[2]!;
      if (!safeSegments(rawPath) || rawPath.includes("\ufffd")) continue;
      const file = normalizeTestPath(rawPath);
      if (requested.has(file)) entries.set(file, entries.has(file) ? null : { rawPath, sha: match[1]! });
    }
  } catch {
    return [];
  }
  const hashes: { path: string; blobSha: string }[] = [];
  let remaining = 32 * 1024 * 1024;
  for (const file of [...requested].sort()) {
    const entry = entries.get(file);
    if (!entry || hashes.length >= 5000 || remaining <= 0) continue;
    try {
      const bytes = await readCheckoutFile(root, entry.rawPath, Math.min(remaining, 2 * 1024 * 1024));
      remaining -= bytes.length;
      const hash = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      if (hash === entry.sha) hashes.push({ path: file, blobSha: hash });
    } catch { /* Untracked, changed, inaccessible or unsafe files are not evidence. */ }
  }
  return hashes;
}

export async function testedRuntime(root: string, env: NodeJS.ProcessEnv) {
  try {
    const { stdout } = await execute("node", ["-p", "JSON.stringify([process.version,process.platform,process.arch])"], {
      cwd: root, env: childEnvironment(env), timeout: 3000, maxBuffer: 4096, encoding: "utf8", windowsHide: true,
    });
    const value: unknown = JSON.parse(stdout);
    if (Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === "string" && /^[a-zA-Z0-9._+-]{1,80}$/.test(item))) {
      return { version: String(value[0]), platform: String(value[1]), arch: String(value[2]) };
    }
  } catch { /* The action runtime may differ from the tested runtime. */ }
  return { version: "unknown", platform: process.platform, arch: process.arch };
}
