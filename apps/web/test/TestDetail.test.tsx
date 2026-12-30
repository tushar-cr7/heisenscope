import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import * as answer from "./support/answers";
import { fakeApi } from "./support/api";

const { detail, environment, pendingDetail, standing, test, tests, testId, scopeId, withheld } = answer;

beforeEach(() => { window.location.hash = `#/?repo=1&branch=main&label=flaky&test=${testId(1)}&scope=${scopeId(1)}`; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

/** Open the link above with this answer for the test. */
async function open(respond: (query: URLSearchParams) => object) {
  const api = fakeApi(({ url }) => url.pathname.endsWith(`/tests/${testId(1)}`) ? respond(url.searchParams) : url.pathname.endsWith("/tests") ? tests("1", [standing(1, "retries")]) : undefined);
  render(<App apiUrl="http://api.test" />);
  fireEvent.change(screen.getByLabelText("Read token"), { target: { value: answer.token("a") } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  return api;
}
const region = (name: string | RegExp) => screen.getByRole("region", { name });
const heading = () => screen.findByRole("heading", { name: "retries", level: 1 });

describe("test detail", () => {
  it("keeps score, failure rate, interval and sensitivity apart", async () => {
    await open(() => test("1", 1, "retries", [detail({ environments: [environment({
      scoreSensitivity: { min: 0.9, max: 0.99 }, evidence: { ...environment().evidence, eligible: 11, unresolved: 1, excluded: { SKIPPED: 4 } },
    })] })]));
    await heading();
    const decision = region("Current label"), evidence = region("Evidence from linux");
    expect(within(decision).getByText("Flaky")).toBeTruthy();
    expect(within(decision).getByText("0.970")).toBeTruthy();
    expect(within(decision).getByText(/not a measured chance that this label is right/)).toBeTruthy();
    expect(within(decision).getByText("Eligible")).toBeTruthy();
    expect(within(evidence).getByText("33.3%")).toBeTruthy();
    expect(within(evidence).getByText("95% credible interval 10.9% to 61.0%")).toBeTruthy();
    expect(within(evidence).getByText(/about the failure rate, not about the score/)).toBeTruthy();
    expect(within(evidence).getByText("Sensitivity bounds 0.900 to 0.990")).toBeTruthy();
    expect(within(evidence).getByText(/carry no probability/)).toBeTruthy();
    expect(within(evidence).getByText("11: 7 passed, 4 failed")).toBeTruthy();
    expect(within(evidence).getByText("4 skipped")).toBeTruthy();
    expect(within(evidence).getByText(/Model version 1/)).toBeTruthy();
    expect(within(evidence).getByRole("img", { name: /Estimate 33.3%, 95% credible interval/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /quarantine/i })).toBeNull();
  });

  it("withholds score, label and eligibility while pending and marks the old ones as history", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let current = test("1", 1, "retries", [detail()]);
    await open(() => current);
    await heading();
    current = test("1", 1, "retries", [pendingDetail()]);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    const decision = region("No current label");
    expect(within(decision).getByText("Pending")).toBeTruthy();
    expect(within(decision).getByText("Not eligible")).toBeTruthy();
    expect(decision.textContent).not.toContain("0.97");
    expect(decision.textContent).toMatch(/said flaky .* That is history, not a decision/);
    expect(screen.queryByRole("region", { name: "Current environments" })).toBeNull();
    const last = region("Last scored evidence");
    expect(last.querySelector(".badge")!.getAttribute("data-mark")).toBe("past");
    expect(screen.getByText(/Context only/)).toBeTruthy();
  });

  it.each([
    ["historical", "STALE_EVIDENCE", /more than 14 days old/], ["incomplete", "RUN_ORDER_CONFLICT", /unclear which environment is current/],
    ["incomplete", "HISTORY_TRUNCATED", /too large to read completely/], ["unavailable", null, /Nothing valid is stored/],
  ] as const)("explains %s evidence (%s)", async (status, reason, text) => {
    await open(() => test("1", 1, "retries", [detail({ ...withheld, status, reason, environments: [environment({ deciding: false })] })]));
    await heading();
    const decision = region("No current label");
    expect(decision.textContent).toMatch(text);
    expect(within(decision).getByText("None")).toBeTruthy();
    expect(within(decision).queryByText("Flaky")).toBeNull();
  });

  it("says that unknown is not stable, and shows no estimate without eligible executions", async () => {
    const evidence = { eligible: 0, failures: 0, passes: 0, unresolved: 0, streak: 0, commits: 0, contradictoryCommits: 0, streakSha: null, excluded: { SKIPPED: 5 } };
    await open(() => test("1", 1, "retries", [detail({ classification: "unknown", reason: "INSUFFICIENT_EVIDENCE", score: null, quarantineEligible: false, environments: [environment({
      classification: "unknown", reason: "INSUFFICIENT_EVIDENCE", score: 0.05, inNewestRun: false, deciding: false, evidence, evidenceFrom: null, evidenceTo: null,
      failureRate: { mean: 0.5, lower: 0.025, upper: 0.975, basis: "none" },
    })] })]));
    await heading();
    expect(region("Current label").textContent).toMatch(/does not mean stable/);
    expect(document.body.textContent).not.toMatch(/50\.0%|97\.5%/); // only the prior
    expect(document.querySelector(".interval")).toBeNull();
    expect(screen.getByText(/no score, failure rate or interval to show/)).toBeTruthy();
  });

  it("separates current from earlier environments and shows the chosen one", async () => {
    const old = environment({ id: "e2", variant: "windows", inNewestRun: false, deciding: false });
    const passing = environment({ classification: "stable", reason: "CONSISTENTLY_PASSING", score: 0.001 });
    await open(() => test("1", 1, "retries", [detail({ classification: "stable", reason: "CONSISTENTLY_PASSING", score: 0.001, quarantineEligible: false, historicalFlaky: true, environments: [old, passing] })]));
    await heading();
    expect(within(region("Current environments")).getByText("Stable").getAttribute("data-mark")).toBe("stable");
    const earlier = region("Earlier environments");
    expect(within(earlier).getByText("Flaky").getAttribute("data-mark")).toBe("past");
    expect(region("Evidence from linux")).toBeTruthy();
    fireEvent.click(within(earlier).getByRole("button", { name: "windows" }));
    expect(region("Evidence from windows").textContent).toMatch(/Context only/);
    expect(region("Current label").textContent).toMatch(/Stable/);
  });

  it("offers every workflow and job that runs the test", async () => {
    const nightly = detail({ scopeId: scopeId(2), scope: { workflow: "Nightly", job: "e2e" }, classification: "stable", reason: "CONSISTENTLY_PASSING", quarantineEligible: false, score: 0.001 });
    await open(query => test("1", 1, "retries", [nightly, detail()], {}, query.get("scope")));
    await heading();
    const scopes = screen.getByRole("navigation", { name: /Workflows and jobs/ });
    expect(within(scopes).getByRole("link", { current: true }).textContent).toContain("CI / unit");
    expect(within(region("Current label")).getByText("Flaky")).toBeTruthy();
    fireEvent.click(within(scopes).getByRole("link", { name: /Nightly/ }));
    await waitFor(() => expect(within(region("Current label")).getByText("Stable")).toBeTruthy());
  });

  it("answers for a test without scores, and for one that does not exist", async () => {
    window.location.hash = `#/?repo=1&branch=main&test=${testId(1)}`;
    let current: object = test("1", 1, "retries", [pendingDetail({ scopeId: null, scope: null, environments: [], previous: null, pendingUploads: 0, pendingSince: null })]);
    await open(() => current);
    await heading();
    expect(screen.getByText("No scored evidence.")).toBeTruthy();
    current = { status: 404, code: "NOT_FOUND" };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/does not exist/);
    expect(screen.queryByRole("heading", { name: "retries" })).toBeNull();
  });

  it("goes back to the list it came from, asks again and moves the focus", async () => {
    const { waiting } = await open(() => test("1", 1, "retries", [detail()]));
    await heading();
    fireEvent.click(screen.getByRole("link", { name: /All tests on main/ }));
    await screen.findByRole("combobox", { name: "Label" });
    expect(waiting("/tests?").map(call => call.url.search)).toEqual(["?branch=main&classification=flaky"]);
    expect(document.activeElement).toBe(screen.getByRole("main"));
    fireEvent.click(await screen.findByRole("link", { name: "retries" }));
    await heading();
    expect(waiting(`/tests/${testId(1)}?`)).toHaveLength(2);
  });
});

describe("which workflow and job is shown", () => {
  const releasePath = ".github/workflows/release.yml";
  const passing = { classification: "stable", reason: "CONSISTENTLY_PASSING", score: 0.001, quarantineEligible: false } as const;
  // Two workflows with one display name and different decisions.
  const release = detail({ ...passing, scopeId: scopeId(2), scope: { workflow: "CI", workflowPath: releasePath, job: "unit" } });
  const both = [detail(), release];
  const bySelection = (query: URLSearchParams) => test("1", 1, "retries", both, {}, query.get("scope"));
  const link = (scope?: string) => { window.location.hash = `#/?repo=1&branch=main&test=${testId(1)}${scope === undefined ? "" : `&scope=${scope}`}`; };
  const scopes = () => screen.getByRole("navigation", { name: /Workflows and jobs/ });

  it.each([["gone", scopeId(9)], ["unreadable", "zz"]])("puts nothing in the place of a bookmarked one that is %s", async (_case, scope) => {
    link(scope);
    await open(query => test("1", 1, "retries", both, {}, query.get("scope") ?? (scope === "zz" ? null : scope)));
    await heading();
    await screen.findByText("This workflow and job is not available.");
    expect(screen.queryByRole("region", { name: /label$/ })).toBeNull();
    expect(screen.queryByText("Eligible")).toBeNull();
    expect(within(scopes()).queryByRole("link", { current: true })).toBeNull();
  });

  it("shows the one named, told apart by path, and follows the choice", async () => {
    link(scopeId(2));
    await open(bySelection);
    await heading();
    expect(within(region("Current label")).getByText("Stable")).toBeTruthy();
    const current = within(scopes()).getByRole("link", { current: true });
    expect(current.textContent).toContain(releasePath);
    const other = within(scopes()).getByRole("link", { name: new RegExp("ci\\.yml") });
    other.focus();
    fireEvent.click(other);
    await waitFor(() => expect(within(region("Current label")).getByText("Flaky")).toBeTruthy());
    expect(window.location.hash).toContain(`scope=${scopeId(1)}`);
    expect(document.activeElement).toBe(other); // the list stayed in place
  });

  it("chooses the first only when none is named", async () => {
    link();
    const { waiting } = await open(bySelection);
    await heading();
    expect(within(region("Current label")).getByText("Flaky")).toBeTruthy();
    expect(waiting("/tests/")[0]!.url.searchParams.has("scope")).toBe(false);
  });

  it("refuses an answer about another one than it asked for", async () => {
    link(scopeId(2));
    await open(() => test("1", 1, "retries", both));
    expect(await screen.findByText(/cannot use safely/)).toBeTruthy();
    expect(screen.queryByText("Flaky")).toBeNull();
  });

  it("pages through a long list and keeps the one shown", async () => {
    link(scopeId(2));
    const { waiting } = await open(query => query.has("after")
      ? test("1", 1, "retries", both, { scopes: [], scopeCount: 201 }, query.get("scope"))
      : test("1", 1, "retries", both, { scopeCount: 201, next: "q.cursor" }, query.get("scope")));
    await heading();
    expect(screen.getByText("201 workflows and jobs run this test.")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "More workflows and jobs" }));
    await screen.findByRole("link", { name: "First page" });
    await waitFor(() => expect(within(region("Current label")).getByText("Stable")).toBeTruthy());
    expect(Object.fromEntries(waiting(`/tests/${testId(1)}?`).at(-1)!.url.searchParams)).toEqual({ branch: "main", scope: scopeId(2), after: "q.cursor" });
  });
});

describe("a link that names no single workflow and job", () => {
  const both = [detail(), detail({ scopeId: scopeId(2), scope: { workflow: "Nightly", job: "e2e" } })];
  // Like the API: without the parameter it chooses the first.
  const respond = (query: URLSearchParams) => test("1", 1, "retries", both, {}, query.get("scope"));
  const base = `#/?repo=1&branch=main&test=${testId(1)}`;
  const invalid = [
    ["empty", "&scope="], ["bare", "&scope"], ["unreadable", "&scope=zz"],
    ["repeated", `&scope=${scopeId(1)}&scope=${scopeId(9)}`], ["repeated, absent first", `&scope=${scopeId(9)}&scope=${scopeId(1)}`],
    ["repeated and empty", "&scope=&scope="],
  ];
  const nothingDecided = async () => {
    await screen.findByText("This workflow and job is not available.");
    expect(screen.queryByRole("region", { name: /label$/ })).toBeNull();
    expect(screen.queryByText("Eligible")).toBeNull();
    expect(screen.queryByText("0.970")).toBeNull();
    expect(within(screen.getByRole("navigation", { name: /Workflows and jobs/ })).queryByRole("link", { current: true })).toBeNull();
  };

  it.each(invalid)("shows no decision from a bookmark: %s", async (_case, suffix) => {
    window.location.hash = base + suffix;
    await open(respond);
    await heading();
    await nothingDecided();
  });

  it.each(invalid)("withdraws the eligible job's decision on navigating there: %s", async (_case, suffix) => {
    for (const from of [`&scope=${scopeId(1)}`, ""]) {
      window.location.hash = base + from;
      await open(respond);
      await screen.findByText("Eligible");
      act(() => { window.location.hash = base + suffix; });
      await nothingDecided();
      cleanup();
    }
  });
});
