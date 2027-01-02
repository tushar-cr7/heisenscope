import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { demoConnection, recordedAt } from "../src/demo/reader";
import { RateBand, ScoreRuler } from "../src/instruments";
import * as answer from "./support/answers";
import { fakeApi } from "./support/api";

const { detail, environment, execution, history, standing, test, tests, testId, scopeId, token } = answer;

beforeEach(() => { window.location.hash = "#/?repo=1&branch=main"; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open() {
  render(<App apiUrl="http://api.test" />);
  fireEvent.change(screen.getByLabelText("Read token"), { target: { value: token("a") } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
}
const branch = () => new URLSearchParams(window.location.hash.slice(3)).get("branch");

describe("branch navigation", () => {
  const names = ["main", ...Array.from({ length: 20 }, (_, i) => `release/${i}`), "hotfix"];
  async function branches(list: string[], hash = "#/?repo=1&branch=main") {
    window.location.hash = hash;
    const api = fakeApi(({ url }) => url.pathname.endsWith("/branches") ? answer.branches("1", list)
      : url.pathname.endsWith("/tests") ? tests("1", [standing(1, "retries")], { branch: url.searchParams.get("branch")! }) : undefined);
    open();
    return { api, nav: await screen.findByRole("navigation", { name: "Branches" }) };
  }

  it("lists the newest with their last upload, marks the current one and shows the rest on request", async () => {
    const { nav } = await branches(names, "#/?repo=1&branch=hotfix");
    expect(within(nav).getAllByRole("link")).toHaveLength(11); // the newest ten and the current one
    expect(within(nav).getByRole("link", { current: "page" }).textContent).toMatch(/^hotfixLast upload 26 Dec 2026/);
    fireEvent.click(within(nav).getByRole("button", { name: "Show all 22" }));
    expect(within(nav).getAllByRole("link")).toHaveLength(22);
  });

  it("finds one in the whole list, and opens nothing that is not on a complete list", async () => {
    const { api, nav } = await branches(names);
    const find = within(nav).getByRole("textbox", { name: "Find a branch" });
    const submit = (value: string) => { fireEvent.change(find, { target: { value } }); fireEvent.submit(find.closest("form")!); };
    submit("release/1"); // eleven match, so there is nothing to open yet
    expect(within(nav).getAllByRole("link").length).toBeGreaterThan(1);
    submit("elsewhere");
    expect(within(nav).getByText("No listed branch matches.")).toBeTruthy();
    expect(branch()).toBe("main");
    submit("HOT");
    await waitFor(() => expect(branch()).toBe("hotfix"));
    for (const { url } of api.waiting("/tests?")) expect(names).toContain(url.searchParams.get("branch"));
  });

  it("needs no search for a short list", async () => {
    const { nav } = await branches(["main", "dev"]);
    expect(within(nav).queryByRole("textbox")).toBeNull();
    fireEvent.click(within(nav).getByRole("link", { name: /^dev/ }));
    await waitFor(() => expect(branch()).toBe("dev"));
  });
});

describe("score and failure rate", () => {
  it("are drawn differently, and each says in words what it is", () => {
    render(<><RateBand mean={.333} lower={.109} upper={.61} past={false} /><ScoreRuler score={.97} bounds={{ min: .9, max: .99 }} past={false} /></>);
    const rate = screen.getByRole("img", { name: "Estimate 33.3%, 95% credible interval 10.9% to 61.0%" });
    const score = screen.getByRole("img", { name: "Score 0.970, from 0.900 to 0.990 depending on the unresolved failures" });
    expect([rate.dataset.kind, score.dataset.kind]).toEqual(["rate", "score"]);
    expect(rate.querySelector<HTMLElement>(".interval-band")!.style.left).toBe("10.9%");
    expect(score.querySelector(".interval-band")).toBeNull(); // no band: the bounds carry no probability
    expect(score.querySelector<HTMLElement>(".interval-bounds")!.style.left).toBe("90%");
  });

  it("show no bounds where there are none, and mark what is past", () => {
    render(<ScoreRuler score={.97} bounds={{ min: .97, max: .97 }} past />);
    const score = screen.getByRole("img");
    expect(score.querySelector(".interval-bounds")).toBeNull();
    expect(score.dataset.past).toBe("true");
  });

  it("leave the list without a score or gauge when nothing current supports one", async () => {
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? tests("1", [standing(1, "retries"), { ...standing(2, "waits"), ...answer.pendingDetail() }]) : undefined);
    open();
    const row = async (name: string) => (await screen.findByRole("link", { name })).closest("tr")!;
    expect((await row("retries")).querySelector(".gauge")).toBeTruthy();
    expect((await row("waits")).querySelector(".gauge, .outcomes")).toBeNull();
    expect((await row("waits")).dataset.withheld).toBe("true");
  });
});

describe("run by run", () => {
  async function timeline(executions: Parameters<typeof history>[0]) {
    window.location.hash = `#/?repo=1&branch=main&test=${testId(1)}&scope=${scopeId(1)}`;
    fakeApi(({ url }) => url.pathname.endsWith("/history") ? history(executions) : url.pathname.endsWith(`/tests/${testId(1)}`) ? test("1", 1, "retries", [detail({ environments: [environment()] })]) : undefined);
    open();
    const region = await screen.findByRole("region", { name: "Run by run" });
    await within(region).findAllByRole("list", { name: /^Commit / });
    return { region, flips: [...region.querySelectorAll(".flips")].map(path => (path.getAttribute("d")!.match(/M/g) ?? []).length) };
  }

  it("draws a flip only between counted runs of one commit", async () => {
    const { flips, region } = await timeline([
      execution("a", "p", 1), execution("a", "f", 2), execution("a", "p", 3), // two
      execution("b", "f", 4),                                                // another commit: none
      execution("c", "p", 5), execution("c", "f", 6, { excluded: "CANCELLED" }), execution("c", "p", 7), // not counted: none
    ]);
    expect(flips).toEqual([2, 0, 0]);
    expect([...region.querySelectorAll(".flip-count")].map(item => item.textContent)).toEqual(["2 flips"]);
  });

  it("keeps the flips of a commit that needs several lines", async () => {
    const runs = Array.from({ length: 23 }, (_, i) => execution("a", i % 2 ? "f" : "p", i));
    const { flips, region } = await timeline(runs);
    expect(flips).toEqual([22]);
    const lefts = within(region).getAllByRole("listitem").map(item => parseInt(item.style.left)).filter(Number.isFinite);
    expect(Math.max(...lefts)).toBeLessThan(240); // fits a phone
  });

  it("reads out the run under the pointer", async () => {
    const { region } = await timeline([execution("a", "p", 1), execution("a", "f", 2)]);
    const readout = region.querySelector(".readout")!;
    expect(readout.textContent).toBe("Point at a run to read it here.");
    fireEvent.pointerEnter(within(within(region).getByRole("list", { name: /^Commit / })).getAllByRole("listitem")[1]!);
    expect(readout.textContent).toMatch(/^aaaaaaa: Failed\. Run 2, attempt 1, .*, 40 ms$/);
  });
});

describe("connection page", () => {
  it.each([[() => Promise.resolve(), "Copied"], [() => Promise.reject(new Error("refused")), "Not possible here. Select the text instead."]] as const)("copies a workflow step, or says that it cannot (%#)", async (write, message) => {
    const writeText = vi.fn<(text: string) => Promise<void>>(write);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as object, { clipboard: { writeText } }));
    fakeApi(() => undefined);
    render(<App apiUrl="http://api.test" />);
    fireEvent.click(screen.getByText("Set up your own repository"));
    fireEvent.click(screen.getByRole("button", { name: "Copy: Upload step" }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(writeText.mock.calls[0]![0]).toContain("tushar-cr7/heisenscope/actions/upload@v0.1.0");
  });

  it("has one heading of the first level, also while loading and after a failure", async () => {
    let down = false;
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? down ? { status: 503, code: "UNAVAILABLE" } : undefined : undefined);
    open();
    await screen.findByText(/Loading results for main/);
    expect(screen.getAllByRole("heading", { level: 1 }).map(item => item.textContent)).toEqual(["main"]);
    cleanup();
    down = true;
    open();
    await screen.findByRole("alert");
    await screen.findByText(/could not be reached/);
    expect(screen.getAllByRole("heading", { level: 1 }).map(item => item.textContent)).toEqual(["main"]);
  });
});

describe("says only what the data shows", () => {
  const scopes = `#/?repo=1&branch=main&test=${testId(1)}&scope=${scopeId(1)}`;
  const none = { eligible: 0, failures: 0, passes: 0, unresolved: 0, streak: 0, commits: 0, contradictoryCommits: 0, streakSha: null, excluded: { SKIPPED: 5 } };

  async function investigate(standing: Parameters<typeof detail>[0]) {
    window.location.hash = scopes;
    fakeApi(({ url }) => url.pathname.endsWith("/history") ? history([]) : url.pathname.endsWith(`/tests/${testId(1)}`) ? test("1", 1, "retries", [detail(standing)]) : undefined);
    open();
    await screen.findByRole("heading", { level: 1, name: "retries" });
  }

  // Such an environment is never current, even when it took part in the newest run and skipped the test.
  it("does not claim that an environment without eligible executions missed the newest run", async () => {
    await investigate({ classification: "unknown", reason: "INSUFFICIENT_EVIDENCE", score: null, quarantineEligible: false, environments: [environment({
      classification: "unknown", reason: "INSUFFICIENT_EVIDENCE", score: 0.05, inNewestRun: false, deciding: false, evidence: none, evidenceFrom: null, evidenceTo: null,
      failureRate: { mean: 0.5, lower: 0.025, upper: 0.975, basis: "none" },
    })] });
    expect(screen.getByRole("region", { name: "Other environments" }).textContent).toMatch(/had no eligible execution/);
  });

  it("says in the table when a failure rate rests on the failing commits alone", async () => {
    await investigate({ classification: "broken", reason: "REPRODUCED_FAILURE", score: 0.002, quarantineEligible: false, environments: [
      environment({ id: "e1", classification: "broken", reason: "REPRODUCED_FAILURE", failureRate: { mean: 0.875, lower: 0.59, upper: 0.996, basis: "failing_code" } }),
      environment({ id: "e2", variant: "windows", deciding: false }),
    ] });
    const rows = within(screen.getByRole("region", { name: "Current environments" })).getAllByRole("row").slice(1);
    expect(rows.map(row => /failing commits only/.test(row.textContent!))).toEqual([true, false]);
  });
});

describe("demo", () => {
  const openDemo = () => render(<App apiUrl="" demo={{ connection: demoConnection, recordedAt }} />);
  beforeEach(() => { window.location.hash = ""; });

  it("offers nothing to refresh, and says that its times are those of the recording", async () => {
    openDemo();
    fireEvent.click((await screen.findAllByRole("link", { name: "backs off between attempts" }))[0]!);
    await screen.findByRole("region", { name: "Run by run" });
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.getByRole("note").textContent).toMatch(/Times are counted from the recording/);
    fireEvent.click(screen.getByRole("link", { name: /All tests on main/ }));
    await screen.findByRole("heading", { level: 1, name: "main" });
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });

  // Nothing led to the first page, so the focus stays at the top, before the skip link and the navigation.
  it("leaves the focus at the top when it opens, and moves it when a test is opened", async () => {
    openDemo();
    const row = (await screen.findAllByRole("link", { name: "backs off between attempts" }))[0]!;
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(row);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
  });
});
