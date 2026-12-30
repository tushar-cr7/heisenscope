import type { Prompt } from "./prompt.js";

export const providerNames = ["gemini", "groq", "openrouter"] as const;
export type ProviderName = typeof providerNames[number];

export type ProviderFailure = "timeout" | "rate_limited" | "unauthorized" | "unavailable" | "oversized";
/** Says only what kind of failure it was. Provider errors can quote the request and its key. */
export class ProviderError extends Error {
  readonly kind: ProviderFailure;
  constructor(kind: ProviderFailure) {
    super("Provider failed: " + kind);
    this.kind = kind;
  }
}

/** Any language model. Returns whatever it answered, unchecked: the caller validates it. */
export interface DiagnosisProvider {
  readonly name: string;
  readonly model: string;
  complete(prompt: Prompt, signal: AbortSignal): Promise<string>;
}

/** Fixed, so that no setting can send evidence anywhere else. */
const endpoints: Record<ProviderName, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
};
const MAX_ANSWER_BYTES = 64 * 1024;

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).length;
    if (size > MAX_ANSWER_BYTES) throw new ProviderError("oversized"); // Leaving the loop cancels the body.
    chunks.push(chunk as Uint8Array);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The three services accept the same request format, so one adapter serves them all. */
export function createProvider({ name, model, apiKey }: { name: ProviderName; model: string; apiKey: string }, send: typeof fetch = fetch): DiagnosisProvider {
  return {
    name, model,
    async complete({ system, user }, signal) {
      let text: string;
      try {
        const response = await send(endpoints[name], {
          method: "POST", redirect: "error", signal,
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model, temperature: 0, max_tokens: 800, response_format: { type: "json_object" },
            messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new ProviderError(response.status === 429 || response.status === 402 ? "rate_limited" : response.status === 401 || response.status === 403 ? "unauthorized" : "unavailable");
        }
        text = await readLimited(response);
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(signal.aborted ? "timeout" : "unavailable");
      }
      // An answer in another shape is an unusable answer, not an outage.
      try {
        const content = (JSON.parse(text) as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
        return typeof content === "string" ? content : "";
      } catch { return ""; }
    },
  };
}
