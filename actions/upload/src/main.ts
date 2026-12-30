import { appendFile } from "node:fs/promises";
import { diagnostic, exitCode, outputLines, runAction } from "./action.js";

const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
try {
  const result = await runAction(process.env, controller.signal);
  console.log(diagnostic(result));
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, outputLines(result), "utf8");
  process.exitCode = exitCode(process.env, result);
} catch {
  console.log("::warning::Heisenscope could not write action outputs (OUTPUT_ERROR).");
  process.exitCode = process.env["INPUT_FAIL-ON-ERROR"]?.trim() === "true" ? 1 : 0;
} finally {
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
}
