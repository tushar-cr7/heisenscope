import { readInputs, input } from "./inputs.js";
import { prepareUpload, requireTrustedEvent } from "./prepare.js";
import { upload } from "./http.js";
import type { RetryOptions, UploadResult } from "./http.js";
import { ActionProblem } from "./problem.js";

export type ActionResult = UploadResult | { status: "skipped" | "failed"; errorCode: string };

export async function runAction(env: NodeJS.ProcessEnv, signal: AbortSignal, retry?: RetryOptions): Promise<ActionResult> {
  try {
    await requireTrustedEvent(env);
    if (signal.aborted) throw new ActionProblem("CANCELLED", true);
    const inputs = readInputs(env);
    const body = await prepareUpload(inputs, env);
    return await upload({ endpoint: inputs.endpoint, token: inputs.token, body: body.body, gzip: body.gzip, signal }, retry);
  } catch (error) {
    const problem = error instanceof ActionProblem ? error : new ActionProblem("ACTION_ERROR");
    return { status: problem.skipped ? "skipped" : "failed", errorCode: problem.code };
  }
}

export function outputLines(result: ActionResult): string {
  return "status=" + result.status + "\nupload-id=" + ("uploadId" in result ? result.uploadId : "") +
    "\nevidence=" + ("evidence" in result ? result.evidence : "") +
    "\nerror-code=" + ("errorCode" in result ? result.errorCode : "") + "\n";
}

export function diagnostic(result: ActionResult): string {
  if ("errorCode" in result) {
    const guidance: Record<string, string> = {
      REPORT_MISSING: " Check the reporter output path.",
      INVALID_REPORT_PATH: " Use a regular XML file inside the checkout.",
      MISSING_TEST_FILE: " Configure the reporter to include relative test-file identities.",
      INVALID_TEST_OUTCOME: " Pass the original test step outcome.",
      UNAUTHORIZED: " Check the repository upload secret.",
      UPLOAD_CONFLICT: " Use distinct execution coordinates for independent runs.",
      REPOSITORY_STORAGE_LIMIT: " Contact the administrator to inspect repository storage.",
      STORAGE_LIMIT: " Contact the administrator to inspect service storage.",
    };
    return (result.status === "failed" ? "::warning::" : "") +
      "Heisenscope upload " + result.status + " (" + result.errorCode + ")." + (guidance[result.errorCode] ?? "");
  }
  return "Heisenscope upload " + result.status + " (" + result.evidence + " evidence).";
}

export function exitCode(env: NodeJS.ProcessEnv, result: ActionResult): number {
  return result.status === "failed" && input(env, "fail-on-error") === "true" ? 1 : 0;
}
