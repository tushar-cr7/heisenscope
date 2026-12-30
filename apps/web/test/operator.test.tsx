import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosisResponseSchema, type DiagnosisResponse } from "@heisenscope/shared/diagnosis";
import { quarantineResponseSchema, quarantinesResponseSchema, type QuarantineEffect, type QuarantineEvent } from "@heisenscope/shared/quarantine";
import { App } from "../src/App";
import { ASOF, branches, detail, environment, pendingDetail, scopeId, standing, test, testId, tests, token, withheld } from "./support/answers";

const MANAGE = "hsm_" + "m".repeat(43), REVISION = "e".repeat(32), reason = "Races with the payment stub.";
const event = (revision: number, action: QuarantineEvent["action"]): QuarantineEvent => ({
  revision, action, at: ASOF, operator: "Ada Example", credential: "token-1", reason: action === "quarantine" ? reason : "The race is fixed.",
  evidence: action === "release" ? null : { revision: REVISION, asOf: ASOF, score: 0.97, modelVersion: 1, environments: [{ variant: "linux", eligible: 10, passes: 7, failures: 3, contradictoryCommits: 1, runId: "100" }] },
});
const target = { repositoryId: "1", branch: "main", testId: testId(1), scopeId: scopeId(1), asOf: ASOF };
function quarantine(history: QuarantineEvent[] = [], effect: QuarantineEffect = "suppressing") {
  const quarantined = history[0]?.action === "quarantine";
  return quarantineResponseSchema.parse({ ...target, quarantined, effect: quarantined ? effect : null, revision: history.length, history });
}
const rules: DiagnosisResponse["rules"] = { cause: "async_timing", confidence: "low", evidence: ["F1"], explanation: "The failure text contains a time limit.", steps: ["await_condition"] };
const diagnosis = (more: Partial<DiagnosisResponse> = {}) => diagnosisResponseSchema.parse({
  ...target, state: "ready", inputRevision: "a".repeat(32), observations: [{ id: "F1", kind: "failure", text: "Error: Test timed out in 5000ms. <img src=x onerror=alert(1)>", count: 3 }],
  rules, model: null, external: "unconfigured", providers: [], outcome: null, ...more,
});

type Answer = object | number | Error;
interface Post { path: string; bearer: string; body: Record<string, unknown> }
/** The state of a small server. Tests change it between requests. */
let server: { standing: ReturnType<typeof detail>; quarantine: Answer; diagnosis: Answer; list: Answer; post: (post: Post) => Answer; posts: Post[] };

beforeEach(() => {
  window.location.hash = `#/?repo=1&branch=main&test=${testId(1)}&scope=${scopeId(1)}`;
  server = { standing: detail(), quarantine: quarantine(), diagnosis: diagnosis(), list: { repositoryId: "1", branch: "main", asOf: ASOF, items: [] }, post: () => 500, posts: [] };
  const codes: Record<number, string> = { 401: "UNAUTHORIZED", 404: "NOT_FOUND", 500: "INTERNAL_ERROR", 503: "UNAVAILABLE" };
  const respond = (answer: Answer) => {
    if (answer instanceof Error) throw answer;
    if (typeof answer === "number") return new Response(JSON.stringify({ error: "x", code: codes[answer] }), { status: answer });
    return new Response(JSON.stringify(answer), { status: "error" in answer ? 409 : 200 });
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input), path = url.pathname, bearer = new Headers(init.headers).get("Authorization")!.slice(7);
    if (path === "/v1/operator") return respond(bearer === MANAGE ? { repositoryId: "1", operator: "Ada Example" } : 401);
    if (init.method === "POST") {
      const post = { path: path + url.search, bearer, body: JSON.parse(init.body as string) as Record<string, unknown> };
      server.posts.push(post);
      return respond(server.post(post));
    }
    if (bearer !== token("a")) return respond(401);
    if (path === "/v1/repositories") return respond({ repositories: [{ repositoryId: "1", owner: "octo", name: "first" }] });
    if (path.endsWith("/branches")) return respond(branches("1", ["main"]));
    if (path.endsWith("/quarantines")) return respond(server.list);
    if (path.endsWith("/quarantine")) return respond(server.quarantine);
    if (path.endsWith("/diagnosis")) return respond(server.diagnosis);
    if (path.endsWith("/tests")) return respond(tests("1", [standing(1, "retries"), standing(2, "adds", { classification: "stable", reason: "CONSISTENTLY_PASSING", score: 0.001, quarantineEligible: false })]));
    return respond(test("1", 1, "retries", [server.standing]));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function open() {
  render(<App apiUrl="http://api.test" />);
  fireEvent.change(screen.getByLabelText("Read token"), { target: { value: token("a") } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
}
const panel = (name = "Quarantine") => screen.findByRole("region", { name });
async function unlock(value = MANAGE) {
  const region = await panel();
  fireEvent.click(await within(region).findByRole("button", { name: "Unlock controls" }));
  fireEvent.change(within(region).getByLabelText("Management token"), { target: { value } });
  fireEvent.click(within(region).getByRole("button", { name: "Unlock" }));
  return region;
}
async function decide(region: HTMLElement, label: string, button: string, text: string) {
  fireEvent.change(await within(region).findByLabelText(label), { target: { value: text } });
  fireEvent.click(within(region).getByRole("button", { name: button }));
}
const urls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url)).join("\n");

describe("quarantine controls", () => {
  it("are hidden from a reader, who still sees who decided what and why", async () => {
    server.quarantine = quarantine([event(3, "quarantine"), event(2, "release"), event(1, "quarantine")]);
    await open();
    const region = await panel();
    expect(await within(region).findByText("Quarantined", { selector: ".panel-state strong" })).toBeTruthy();
    expect(region.textContent).toMatch(/Operator decision.*In effect.*still recorded and scored/s);
    expect(within(region).getAllByRole("listitem").map(item => /^(Quarantined|Released) by Ada Example/.exec(item.textContent!)?.[1])).toEqual(["Quarantined", "Released", "Quarantined"]);
    expect(region.textContent).toContain("linux: 3 failed, 7 passed, 1 contradictory commit");
    expect(within(region).queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /quarantine/i })).toBeNull();
  });

  it("refuse read and upload tokens without sending them, and explain a rejected one", async () => {
    await open();
    const region = await unlock("hsr_" + "a".repeat(43));
    expect(within(region).getByRole("alert").textContent).toMatch(/starts with hsm_/);
    expect(urls()).not.toContain("/v1/operator");
    fireEvent.change(within(region).getByLabelText("Management token"), { target: { value: "hsm_" + "x".repeat(43) } });
    fireEvent.click(within(region).getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(within(region).getByRole("alert").textContent).toMatch(/does not accept this token/));
    expect(within(region).queryByLabelText(/Reason/)).toBeNull();
  });

  it("record a decision on exactly the evidence that was shown", async () => {
    await open();
    const region = await unlock();
    await decide(region, "Reason for the quarantine", "Quarantine this test", "flaky");
    expect(within(region).getByText(/at least 10 characters/)).toBeTruthy();
    expect(server.posts).toEqual([]);
    server.post = () => server.quarantine = quarantine([event(1, "quarantine")]);
    await decide(region, "Reason for the quarantine", "Quarantine this test", `  ${reason} `);
    await within(region).findByLabelText("Reason for the release");
    expect(server.posts).toEqual([{ path: `/v1/repositories/1/tests/${testId(1)}/quarantine`, bearer: MANAGE,
      body: { action: "quarantine", branch: "main", scope: scopeId(1), reason, revision: 0, evidenceRevision: REVISION } }]);
    server.post = () => server.quarantine = quarantine([event(2, "release"), event(1, "quarantine")]);
    await decide(region, "Reason for the release", "Release from quarantine", "The race is fixed.");
    await within(region).findByText("Not quarantined");
    expect(server.posts[1]!.body).toEqual({ action: "release", branch: "main", scope: scopeId(1), reason: "The race is fixed.", revision: 1 });
    // The token is nowhere on the page, in the address or in storage.
    expect(document.documentElement.outerHTML + window.location.href + JSON.stringify({ ...localStorage, ...sessionStorage }) + urls()).not.toContain(MANAGE);
  });

  it.each([
    [{ error: "x", code: "EVIDENCE_CHANGED" }, /evidence is newer than what you saw/], [{ error: "x", code: "NOT_ELIGIBLE" }, /not currently flaky/],
    [{ error: "x", code: "QUARANTINE_CHANGED" }, /Somebody decided about this test/], [new TypeError("Failed to fetch"), /may or may not have been recorded/], [{ unexpected: true }, /cannot use/],
  ] as [Answer, RegExp][])("say what became of a refused decision (%#)", async (answer, text) => {
    await open();
    const region = await unlock();
    // Another operator was faster, which replaces the form. The message must survive that.
    server.post = () => { server.quarantine = quarantine([event(1, "quarantine")]); return answer; };
    await decide(region, "Reason for the quarantine", "Quarantine this test", reason);
    await within(region).findByLabelText("Reason for the release");
    expect(within(region).getAllByRole("alert").map(item => item.textContent).join()).toMatch(text);
  });

  it("lock again when the token is revoked or on request", async () => {
    await open();
    const region = await unlock();
    server.post = () => 401;
    await decide(region, "Reason for the quarantine", "Quarantine this test", reason);
    await within(region).findByRole("button", { name: "Unlock controls" });
    expect(region.textContent).toMatch(/no longer accepted/);
    await unlock();
    await screen.findByText(/Controls unlocked for Ada Example/);
    fireEvent.click(screen.getByRole("button", { name: "Lock" }));
    expect(await within(region).findByRole("button", { name: "Unlock controls" })).toBeTruthy();
  });

  it("offer no quarantine without a current flaky label", async () => {
    server.standing = pendingDetail();
    await open();
    const region = await unlock();
    await within(region).findByText(/only while its current label is flaky/);
    expect(within(region).queryByRole("button", { name: /quarantine/i })).toBeNull();
  });

  it("are disabled while the page could not be confirmed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open();
    const region = await unlock();
    const button = await within(region).findByRole<HTMLButtonElement>("button", { name: "Quarantine this test" });
    expect(button.disabled).toBe(false);
    server.quarantine = 503;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(button.disabled).toBe(true);
  });

  it.each([["pending", "Paused"], ["broken", "Not in effect"], ["stable", "Not in effect"], ["historical", "Not in effect"], ["unavailable", "Not in effect"]] as const)("show that a quarantine is suspended while %s", async (effect, text) => {
    server.quarantine = quarantine([event(1, "quarantine")], effect);
    await open();
    expect(await within(await panel()).findByText(text)).toBeTruthy();
  });

  it("say so when the state cannot be read, and never show another test's", async () => {
    server.quarantine = { ...quarantine([event(1, "quarantine")]), testId: testId(9) };
    await open();
    const region = await panel();
    expect((await within(region).findByRole("alert")).textContent).toMatch(/could not be read/);
    expect(region.textContent).not.toContain("Ada");
  });
});

describe("root-cause panel", () => {
  const name = "Why it might be flaky";
  it("shows the evidence as text and tells rules, AI and statistics apart", async () => {
    server.diagnosis = diagnosis({ external: "available", providers: ["groq"], model: { provider: "groq", model: "m-1", analysedAt: ASOF, valid: true,
      hypothesis: { cause: "network", confidence: "high", evidence: ["F1"], explanation: "A service may have been slow.", steps: ["stub_network"] } } });
    await open();
    const region = await panel(name);
    await within(region).findByText("Timing or a race");
    expect(region.textContent).toMatch(/Hypotheses.*change neither the label, the score nor a quarantine.*From a language model AI-generated.*Optional and experimental.*accuracy has not been measured.*Network or a remote service.*Strong indication, not a probability.*groq, m-1.*It can be wrong.*Experimental fallback: fixed rules, no AI.*rarely found a cause/s);
    // With a usable model answer the rules are only a folded-away fallback.
    expect(within(region).getByText("Experimental fallback: fixed rules, no AI").closest("details")!.open).toBe(false);
    expect(region.querySelector("img")).toBeNull();
    expect(region.querySelector("pre")!.textContent).toContain("<img src=x");
    expect(within(screen.getByRole("region", { name: "Current label" })).getByText("Statistical detection")).toBeTruthy();
    expect(within(await panel()).getByText("Operator decision")).toBeTruthy();
  });

  it("presents the rules as an experimental fallback when no model has answered", async () => {
    await open();
    const region = await panel(name);
    expect(await within(region).findByRole("heading", { name: "Experimental fallback: fixed rules no AI" })).toBeTruthy();
    expect(region.textContent).toMatch(/Keyword matching.*can be wrong.*Timing or a race/s);
    expect(region.querySelector("details")).toBeNull();
  });

  it.each([["insufficient", /left a message/], ["not_applicable", /no flakiness to explain/], ["withheld", /being updated, too old or missing/]] as const)("explains the state %s", async (state, text) => {
    server.diagnosis = diagnosis({ state, inputRevision: null, observations: [], rules: null });
    await open();
    expect(await within(await panel(name)).findByText(text)).toBeTruthy();
  });

  it.each([["unconfigured", /No language model is configured/], ["not_cleared", /not cleared to send/], ["content_withheld", /reads like instructions/]] as const)("offers no request when %s", async (external, text) => {
    server.diagnosis = diagnosis({ external });
    await open();
    await unlock();
    const region = await panel(name);
    expect(await within(region).findByText(text)).toBeTruthy();
    expect(within(region).queryByRole("button", { name: "Ask the language model" })).toBeNull();
  });

  it("asks only on an operator's click, names the service, and reports the outcome", async () => {
    server.diagnosis = diagnosis({ external: "available", providers: ["gemini", "groq"] });
    await open();
    const region = await panel(name);
    await within(region).findByText(/No language model has been asked/);
    await unlock();
    const ask = await within(region).findByRole("button", { name: "Ask the language model" });
    expect(region.textContent).toContain("Sends exactly the observations above to gemini, or if that fails to groq, and nothing else.");
    expect(server.posts).toEqual([]);
    server.post = () => diagnosis({ external: "available", providers: ["gemini", "groq"], outcome: "outage" });
    fireEvent.click(ask);
    await within(region).findByText(/could answer just now/);
    expect(server.posts).toEqual([{ path: `/v1/repositories/1/tests/${testId(1)}/diagnosis`, bearer: MANAGE, body: { branch: "main", scope: scopeId(1), inputRevision: "a".repeat(32) } }]);
    expect(within(region).getByText("Timing or a race")).toBeTruthy(); // the rules stay
    server.post = () => ({ error: "x", code: "EVIDENCE_CHANGED" });
    fireEvent.click(within(region).getByRole("button", { name: "Ask the language model" }));
    await within(region).findByText(/newer observations/);
  });

  it("survives an outage of its own without hiding the evidence", async () => {
    server.diagnosis = 503;
    await open();
    expect((await within(await panel(name)).findByRole("alert")).textContent).toMatch(/could not be read/);
    expect(screen.getByRole("region", { name: "Evidence from linux" })).toBeTruthy();
  });
});

describe("branch page", () => {
  const item = (n: number, effect: QuarantineEffect) => ({ testId: testId(n), scopeId: scopeId(1), identity: { file: "src/retries.test.ts", suite: "", name: "retries" }, scope: { workflow: "CI", job: "unit" }, effect, since: ASOF, operator: "Ada Example", reason });
  beforeEach(() => { window.location.hash = "#/?repo=1&branch=main"; });

  it("lists what is quarantined and marks it in the table", async () => {
    server.list = quarantinesResponseSchema.parse({ repositoryId: "1", branch: "main", asOf: ASOF, items: [item(1, "broken")] });
    await open();
    const group = (await screen.findByRole("heading", { name: /Quarantined by an operator/ })).closest("details")!;
    expect(group.textContent).toMatch(/retries.*CI \/ unit.*Not in effect.*Ada Example.*Races with the payment stub/s);
    const rows = within(await screen.findByRole("region", { name: "Tests" })).getAllByRole("row").slice(1);
    expect(rows.map(row => row.textContent!.includes("quarantined"))).toEqual([true, false]);
  });

  it("says when the list could not be read instead of implying that nothing is quarantined", async () => {
    server.list = 503;
    await open();
    expect(await screen.findByText(/could not be read just now/)).toBeTruthy();
    expect(await screen.findByRole("link", { name: "retries" })).toBeTruthy();
  });
});

it("keeps the eligibility of the statistical model apart from the decision", async () => {
  server.standing = detail({ ...withheld, status: "historical", reason: "STALE_EVIDENCE", environments: [environment({ deciding: false })] });
  server.quarantine = quarantine([event(1, "quarantine")], "historical");
  await open();
  const label = await screen.findByRole("region", { name: "No current label" });
  expect(within(label).getByText("Not eligible")).toBeTruthy();
  expect(await within(await panel()).findByText("Quarantined", { selector: ".panel-state strong" })).toBeTruthy();
});
