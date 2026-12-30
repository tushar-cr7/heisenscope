// Release verifier. The original verifier and its manifest are preserved under data/manifests.
//   node eval/src/freeze.ts check
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { SCORING_PARAMETERS } from "@heisenscope/shared/scoring";
import { at, evalRoot, readJson, sha256 } from "./files.ts";

export const MODEL_COMMIT = "9735a996c2d36fe4ac89f650ec2482f765a1aa83";
const MANIFEST = at("data", "manifests", "freeze.json");
const ORIGINAL = "eval/data/manifests/freeze.original.ts.txt";
// Trees from MODEL_COMMIT. These objects also exist in the squashed release.
export const SCORING_TREE = "a64eaf2d0359b4fd7b989dde1f6c7e872d857104";
const PARSER_TREE = "af58ad363157e7e13876fbcdbee8cca5bff397d0";
const repository = path.join(evalRoot, "..");
const MODEL = ["baseline", "evidence", "index", "model", "parameters", "score"].map(name => `packages/shared/src/scoring/${name}.ts`);
const PARSER = ["identity", "index", "normalize", "redact", "xml"].map(name => `packages/shared/src/junit/${name}.ts`);
const HARNESS = ["collect-zoo", "config", "detect", "detect-cli", "evaluate", "files", "freeze", "inject", "metrics", "random", "run", "stats"]
  .map(name => `eval/src/${name}.ts`);
const FROZEN = [...MODEL, ...PARSER, ...HARNESS, "eval/protocol.md", "eval/data/truth/zoo-labels.json"];

interface Freeze { modelCommit: string; parameters: typeof SCORING_PARAMETERS; files: Record<string, string> }
// A Windows checkout may hold CRLF where Git stores LF. That is not a change.
const digest = (data: Uint8Array) => sha256(Buffer.from(data).toString("utf8").replaceAll("\r\n", "\n"));
const git = (...args: string[]) => execFileSync("git", args, { cwd: repository });

function current(): Freeze {
  return { modelCommit: MODEL_COMMIT, parameters: SCORING_PARAMETERS,
    files: Object.fromEntries(FROZEN.map(file => [file, digest(readFileSync(path.join(repository, file === "eval/src/freeze.ts" ? ORIGINAL : file)))])) };
}

export function verifyFreeze({ committed = false } = {}): Freeze {
  if (digest(readFileSync(MANIFEST)) !== "11c54034510a4d43bb60414b954cd13cdf43fb96a530ae9b86840b32b90a52c9") throw new Error("Original freeze manifest changed");
  const frozen = readJson<Freeze>(MANIFEST), now = current();
  const changed = FROZEN.filter(file => frozen.files[file] !== now.files[file]);
  if (JSON.stringify(frozen.parameters) !== JSON.stringify(now.parameters)) changed.push("parameters");
  for (const file of [...MODEL, ...PARSER]) {
    const tree = MODEL.includes(file) ? SCORING_TREE : PARSER_TREE;
    if (digest(git("show", `${tree}:${path.basename(file)}`)) !== now.files[file]) changed.push(`${file} (differs from the release candidate)`);
  }
  if (changed.length) throw new Error(`Changed since the freeze: ${changed.join(", ")}`);
  if (committed) {
    for (const file of ["eval/data/manifests/freeze.json", ORIGINAL, ...FROZEN]) {
      if (digest(git("show", `HEAD:${file}`)) !== digest(readFileSync(path.join(repository, file)))) throw new Error(`Not committed: ${file}`);
    }
  }
  return frozen;
}

if (import.meta.main) {
  if (process.argv[2] !== "check") throw new Error("Usage: node eval/src/freeze.ts check");
  verifyFreeze();
  process.stdout.write(`Freeze holds for ${FROZEN.length} files, model ${MODEL_COMMIT.slice(0, 7)}\n`);
}
