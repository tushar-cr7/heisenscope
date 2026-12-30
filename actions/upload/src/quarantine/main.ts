import { appendFile } from "node:fs/promises";
import { describe, gateOutputs, runGate } from "./gate.js";

const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
process.exitCode = 1; // Only a complete, positive answer changes this.
try {
  const result = await runGate(process.env, controller.signal);
  for (const line of describe(result)) console.log(line);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, gateOutputs(result), "utf8");
  if (result.result !== "failed") process.exitCode = 0;
} catch {
  console.log("::error::The test failure stands (ACTION_ERROR).");
} finally {
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
}
