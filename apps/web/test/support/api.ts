import { vi } from "vitest";
import { branches, token } from "./answers";

type Answer = object | { status: number; code?: string; retryAfter?: string };
interface Call { url: URL; token: string; signal: AbortSignal; respond: (answer: Answer) => void }
type Handler = (call: Call) => Answer | undefined | Promise<Answer>;

const isFailure = (answer: Answer): answer is { status: number; code?: string; retryAfter?: string } => "status" in answer;
function toResponse(answer: Answer): Response {
  if (!isFailure(answer)) return new Response(JSON.stringify(answer), { status: 200 });
  return new Response(JSON.stringify({ error: "x", code: answer.code }), { status: answer.status, headers: answer.retryAfter ? { "Retry-After": answer.retryAfter } : {} });
}

/** Stands in for the network. Two repositories, 1 ("aaa…") and 2 ("bbb…"), with a main branch. A
 * handler that returns nothing leaves the request open, to be answered later through `calls`. */
export function fakeApi(handle: Handler) {
  const calls: Call[] = [];
  const fetchMock = vi.fn((input: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const url = new URL(input), bearer = new Headers(init.headers).get("Authorization")!.slice(7), signal = init.signal!;
    const call: Call = { url, token: bearer, signal, respond: answer => resolve(toResponse(answer)) };
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    const owner = bearer === token("a") ? "1" : bearer === token("b") ? "2" : null;
    if (!owner) return call.respond({ status: 401, code: "UNAUTHORIZED" });
    if (url.pathname === "/v1/repositories") return call.respond({ repositories: [{ repositoryId: owner, owner: "octo", name: owner === "1" ? "first" : "second" }] });
    calls.push(call);
    void Promise.resolve(handle(call)).then(answer => {
      if (answer) call.respond(answer);
      else if (url.pathname.endsWith("/branches")) call.respond(branches(owner, ["main", "dev"]));
    }, () => reject(new TypeError("Failed to fetch")));
  }));
  vi.stubGlobal("fetch", fetchMock);
  const waiting = (part: string) => calls.filter(call => (call.url.pathname + call.url.search).includes(part));
  return { calls, fetchMock, waiting };
}
