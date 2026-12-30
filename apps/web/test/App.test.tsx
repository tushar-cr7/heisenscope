import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import * as answer from "./support/answers";
import { fakeApi } from "./support/api";

const { standing, tests, token, withheld } = answer;
const flaky = standing(1, "retries");
const stable = standing(2, "adds", { classification: "stable", reason: "CONSISTENTLY_PASSING", score: 0.001, quarantineEligible: false });
const pending = (name = "retries") => ({ ...standing(1, name), ...answer.pendingDetail() });

beforeEach(() => { window.location.hash = ""; });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function connect(letter = "a") {
  fireEvent.change(screen.getByLabelText("Read token"), { target: { value: token(letter) } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
}
async function open(letter = "a") {
  render(<App apiUrl="http://api.test" />);
  connect(letter);
  await screen.findByRole("combobox", { name: "Repository" });
}
async function both() {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
  connect("b");
  await screen.findByRole("option", { name: "octo/second" });
}
const select = (name: string, value: string) => fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
const row = (name: string) => screen.getByRole("link", { name }).closest("tr")!;
/** The number on a total, for example "Flaky". */
const total = (name: string) => screen.getAllByRole("link").find(link => link.classList.contains("total") && link.textContent?.startsWith(name))!.querySelector(".total-value")!.textContent;
const hide = (hidden: boolean) => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("connecting", () => {
  it("rejects a malformed token and an upload token without sending either", () => {
    const { fetchMock } = fakeApi(() => undefined);
    render(<App apiUrl="http://api.test" />);
    const input = screen.getByLabelText<HTMLInputElement>("Read token");
    expect(input.type).toBe("password");
    for (const [value, message] of [["nonsense", /starts with hsr_/], ["hsc_" + "a".repeat(43), /upload token/]] as const) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Connect" }));
      expect(screen.getByRole("alert").textContent).toMatch(message);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains a token the server does not accept", async () => {
    fakeApi(() => undefined);
    render(<App apiUrl="http://api.test" />);
    connect("z");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/does not accept this read token/));
  });

  it("sends the token in a header only and stores it nowhere", async () => {
    const { fetchMock } = fakeApi(({ url }) => url.pathname.endsWith("/tests") ? tests("1", [flaky]) : undefined);
    const store = vi.spyOn(Storage.prototype, "setItem");
    await open();
    await screen.findByRole("link", { name: "retries" });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).not.toContain(token("a"));
      expect(init).toMatchObject({ headers: { Authorization: `Bearer ${token("a")}` }, credentials: "omit", cache: "no-store" });
    }
    expect(store).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
    expect(window.location.href + document.body.innerHTML).not.toContain(token("a"));
  });

  it("opens a link after connecting, and says which repository it needs", async () => {
    window.location.hash = `#/?repo=1&branch=dev&label=flaky`;
    const { waiting } = fakeApi(({ url }) => url.pathname.endsWith("/tests") ? tests("1", [flaky], { branch: "dev" }) : undefined);
    render(<App apiUrl="http://api.test" />);
    expect(screen.getByRole("status").textContent).toContain("repository 1");
    connect();
    await screen.findByRole("link", { name: "retries" });
    expect(waiting("/tests?")[0]!.url.search).toBe("?branch=dev&classification=flaky");
  });

  it("forgets a revoked token and everything it had loaded", async () => {
    let revoked = false;
    fakeApi(({ url }) => revoked ? { status: 401, code: "UNAUTHORIZED" } : url.pathname.endsWith("/tests") ? tests("1", [flaky]) : undefined);
    await open();
    await screen.findByRole("link", { name: "retries" });
    revoked = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByText(/no longer accepted/)).textContent).toContain("octo/first");
    expect(screen.queryByText("retries")).toBeNull();
  });
});

describe("overview and tests", () => {
  it("shows a loading state, then totals and rows of the same answer", async () => {
    const { waiting } = fakeApi(() => undefined);
    await open();
    await waitFor(() => expect(waiting("/tests?")).toHaveLength(1));
    expect(screen.getByText(/Loading results for main/)).toBeTruthy();
    const old = standing(3, "guest", { ...withheld, status: "historical", reason: "STALE_EVIDENCE", environments: [] });
    const thin = standing(4, "wallet", { classification: "unknown", reason: "INSUFFICIENT_EVIDENCE", score: 0.008, quarantineEligible: false });
    waiting("/tests?")[0]!.respond(tests("1", [flaky, thin, stable, old]));
    await screen.findByRole("link", { name: "retries" });
    expect(["Broken", "Flaky", "Unknown", "Stable", "Pending", "Historical"].map(total)).toEqual(["0", "1", "1", "1", "0", "1"]);
    expect(screen.getByText(/4 test standings/)).toBeTruthy();
    expect(within(row("retries")).getByText("Flaky")).toBeTruthy();
    expect(within(row("retries")).getByText("3 failed, 7 passed")).toBeTruthy();
    expect(within(row("wallet")).getByText("Unknown")).toBeTruthy();   // never shown as stable
    expect(within(row("guest")).getByText("Historical")).toBeTruthy(); // and history not as unknown
  });

  it("distinguishes nothing scored yet, nothing at all and nothing matching", async () => {
    let answers = tests("1", [], {}, { pendingUploads: 2 });
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? answers : undefined);
    await open();
    await screen.findByText("Waiting for the first scores.");
    answers = tests("1", []);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("No scored tests on this branch.");
    select("Label", "broken");
    await screen.findByText("No test matches this filter.");
  });

  it("says so when a repository has no reports", async () => {
    fakeApi(({ url }) => url.pathname.endsWith("/branches") ? answer.branches("1", []) : undefined);
    await open();
    await screen.findByText("No reports yet.");
  });

  it("filters on the server, keeps the focus and does not show the old rows meanwhile", async () => {
    const { waiting } = fakeApi(({ url }) => url.pathname.endsWith("/tests") && !url.searchParams.has("classification") ? tests("1", [flaky, stable]) : undefined);
    await open();
    await screen.findByRole("link", { name: "retries" });
    const filter = screen.getByRole("combobox", { name: "Label" });
    filter.focus();
    select("Label", "stable");
    await waitFor(() => expect(waiting("classification=stable")).toHaveLength(1));
    expect(screen.queryByRole("link", { name: "retries" })).toBeNull();
    expect(document.querySelector("[data-unconfirmed]")).toBeTruthy();
    expect(document.activeElement).toBe(filter);
    waiting("classification=stable")[0]!.respond(tests("1", [stable], {}, tests("1", [flaky, stable]).summary));
    await screen.findByRole("link", { name: "adds" });
    expect(screen.getByText("1 of 1 shown")).toBeTruthy();
    expect(total("Flaky")).toBe("1"); // totals still cover the branch
    expect(document.querySelector("[data-unconfirmed]")).toBeNull();
  });

  it("pages forward and back, one page at a time", async () => {
    const pages: Record<string, object> = {
      "": tests("1", [flaky], { next: "c1" }), c1: tests("1", [stable], { next: "c2" }), c2: tests("1", [standing(3, "third")]),
    };
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? pages[url.searchParams.get("after") ?? ""]! : undefined);
    await open();
    fireEvent.click(await screen.findByRole("link", { name: "Next page" }));
    await screen.findByRole("link", { name: "adds" });
    expect(screen.queryByRole("link", { name: "retries" })).toBeNull();
    expect(screen.getByRole("link", { name: "First page" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Next page" }));
    await screen.findByRole("link", { name: "third" });
    expect(screen.queryByRole("link", { name: "Next page" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Previous page" }));
    await screen.findByRole("link", { name: "adds" });
  });

  it("offers a way out of an outdated page link", async () => {
    window.location.hash = "#/?repo=1&branch=main&after=old";
    fakeApi(({ url }) => url.searchParams.has("after") ? { status: 400, code: "INVALID_CURSOR" } : url.pathname.endsWith("/tests") ? tests("1", [flaky]) : undefined);
    await open();
    fireEvent.click(await screen.findByRole("link", { name: "Show all results" }));
    await screen.findByRole("link", { name: "retries" });
  });

  it("moves between tests with the arrow keys and opens one with a link", async () => {
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? tests("1", [flaky, stable]) : undefined);
    await open();
    const first = await screen.findByRole("link", { name: "retries" }), second = screen.getByRole("link", { name: "adds" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute("href")).toContain(`test=${answer.testId(1)}`);
    expect(screen.getAllByRole("columnheader").map(cell => cell.textContent)).toEqual(["Test", "Workflow / job", "Label", "Flakiness score", "Evidence"]);
    for (const control of screen.getAllByRole("combobox")) expect(control.closest("label")).toBeTruthy();
  });
});

describe("authority", () => {
  it("withdraws a label as soon as an update makes it pending, and restores one only after scoring", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let current = tests("1", [flaky]);
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? current : undefined);
    await open();
    await screen.findByText("Flaky", { selector: ".badge" });
    current = tests("1", [pending()]);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(within(row("retries")).getByText("Pending")).toBeTruthy();
    expect(row("retries").textContent).not.toContain("0.97");
    expect(within(row("retries")).getByText("was flaky before")).toBeTruthy();
    expect([total("Flaky"), total("Pending")]).toEqual(["0", "1"]);
    expect(screen.getByText(/1 upload waiting to be scored/)).toBeTruthy();
    current = tests("1", [flaky]);
    await act(() => vi.advanceTimersByTimeAsync(5_000)); // asks more often while something waits
    expect(within(row("retries")).getByText("Flaky")).toBeTruthy();
  });

  it("refuses an answer that gives a label to a test that is not current", async () => {
    const bad = structuredClone(tests("1", [pending()]));
    bad.items[0]!.classification = "flaky";
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? bad : undefined);
    await open();
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot use safely/);
    expect(screen.queryByText("retries")).toBeNull();
  });

  it("marks results it cannot confirm, retries by itself and recovers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let down = false;
    fakeApi(({ url }) => down ? { status: 503, code: "UNAVAILABLE", retryAfter: "8" } : url.pathname.endsWith("/tests") ? tests("1", [flaky]) : undefined);
    await open();
    await screen.findByRole("link", { name: "retries" });
    down = true;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText("Could not refresh.")).toBeTruthy();
    expect(document.querySelector("[data-unconfirmed]")).toBeTruthy();
    down = false;
    await act(() => vi.advanceTimersByTimeAsync(7_000)); // the server asked for 8 seconds
    expect(document.querySelector("[data-unconfirmed]")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(document.querySelector("[data-unconfirmed]")).toBeNull();
  });

  it("stops asking while hidden and does not present an old answer as confirmed afterwards", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { waiting } = fakeApi(({ url }) => url.pathname.endsWith("/tests") && waiting("/tests?").length === 1 ? tests("1", [flaky]) : undefined);
    await open();
    await screen.findByRole("link", { name: "retries" });
    hide(true);
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(waiting("/tests?")).toHaveLength(1);
    act(() => hide(false));
    expect(screen.getByText("Checking for newer results.")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(waiting("/tests?")).toHaveLength(2);
    waiting("/tests?")[1]!.respond(tests("1", [pending()]));
    await screen.findByText("Pending", { selector: ".badge" });
    expect(document.querySelector("[data-unconfirmed]")).toBeNull();
  });
});

describe("failures", () => {
  it("shows a retryable error, and results after a retry", async () => {
    let down = true;
    fakeApi(({ url }) => !url.pathname.endsWith("/tests") ? undefined : down ? Promise.reject(new Error("offline")) : tests("1", [flaky]));
    await open();
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be reached.*Trying again automatically/);
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("link", { name: "retries" });
  });

  it("explains a slow start and gives up after a minute", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { waiting } = fakeApi(() => undefined);
    await open();
    await waitFor(() => expect(waiting("/tests?")).toHaveLength(1));
    expect(screen.queryByText(/Waking the server/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(screen.getByText(/Waking the server/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(56_000));
    expect(waiting("/tests?")[0]!.signal.aborted).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("stops everything when it is closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { waiting, fetchMock } = fakeApi(() => undefined);
    const { unmount } = render(<App apiUrl="http://api.test" />);
    connect();
    await waitFor(() => expect(waiting("/tests?")).toHaveLength(1));
    unmount();
    expect(waiting("/tests?")[0]!.signal.aborted).toBe(true);
    const before = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock.mock.calls.length).toBe(before);
  });
});

describe("switching", () => {
  it("never shows one repository's results under another, however late they arrive", async () => {
    const { waiting } = fakeApi(() => undefined);
    await both();
    await waitFor(() => expect(waiting("/repositories/2/tests?")).toHaveLength(1));
    select("Repository", "1");
    const open1 = () => waiting("/repositories/1/tests?").filter(call => !call.signal.aborted);
    await waitFor(() => expect(open1()).toHaveLength(1));
    const second = waiting("/repositories/2/tests?")[0]!;
    expect(second.signal.aborted).toBe(true);
    second.respond(tests("2", [standing(9, "theirs")]));
    open1()[0]!.respond(tests("1", [flaky]));
    await screen.findByRole("link", { name: "retries" });
    expect(screen.queryByText("theirs")).toBeNull();

    // Loaded results disappear in the same render as the switch.
    select("Repository", "2");
    act(() => { window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(screen.queryByText("retries")).toBeNull();
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Repository" }).value).toBe("2");
    for (const { url, token: bearer } of waiting("/repositories/")) expect(bearer).toBe(token(url.pathname.includes("/repositories/1/") ? "a" : "b"));
  });

  it("shows only the branch chosen last after quick changes", async () => {
    const { waiting } = fakeApi(() => undefined);
    await open();
    await waitFor(() => expect(waiting("/tests?branch=main")).toHaveLength(1));
    for (const branch of ["dev", "main", "dev"]) {
      select("Branch", branch);
      await waitFor(() => expect(new URLSearchParams(window.location.hash.slice(3)).get("branch")).toBe(branch));
      await waitFor(() => expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Branch" }).value).toBe(branch));
    }
    await waitFor(() => expect(waiting("/tests?branch=dev")).toHaveLength(2));
    waiting("/tests?branch=dev")[1]!.respond(tests("1", [stable], { branch: "dev" }));
    waiting("/tests?branch=dev")[0]!.respond(tests("1", [flaky], { branch: "dev" }));
    for (const call of waiting("/tests?branch=main")) call.respond(tests("1", [flaky]));
    await screen.findByRole("link", { name: "adds" });
    expect(screen.queryByText("retries")).toBeNull();
    expect([...waiting("/tests?branch=main"), waiting("/tests?branch=dev")[0]!].every(call => call.signal.aborted)).toBe(true);
  });

  it.each([["repository", { repositoryId: "2" }], ["branch", { branch: "dev" }]])("refuses an answer about another %s", async (_name, wrong) => {
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? { ...tests("1", [flaky]), ...wrong } : undefined);
    await open();
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot use safely/);
    expect(screen.queryByText("retries")).toBeNull();
  });
});

describe("upload age", () => {
  it("comes with the standings, also when the branch list cannot be refreshed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const listed = { ...answer.branches("1", ["main"]), branches: [{ name: "main", lastUploadAt: "2026-12-25T12:00:00.000Z" }] };
    let listFails = false, uploaded = false;
    const { waiting } = fakeApi(({ url }) => url.pathname.endsWith("/branches") ? (listFails ? { status: 503, code: "UNAVAILABLE" } : listed)
      : tests("1", [uploaded ? pending() : flaky], {}, { lastUploadAt: uploaded ? answer.ASOF : "2026-12-25T12:00:00.000Z" }));
    await open();
    await screen.findByText("All uploads are scored.");
    const freshness = () => document.querySelector(".overview .freshness")!.textContent;
    expect(freshness()).toContain("Last upload 24 h ago");

    listFails = true;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(waiting("/branches").length).toBeGreaterThan(1);
    uploaded = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText(/1 upload waiting to be scored/);
    expect(freshness()).toContain("Last upload just now");
  });
});

describe("broken", () => {
  it("is described by its recent commits, because earlier ones may have passed", async () => {
    const broken = standing(3, "broke", { classification: "broken", reason: "REPRODUCED_FAILURE", score: 0.002, quarantineEligible: false,
      environments: [answer.environment({ classification: "broken", reason: "REPRODUCED_FAILURE", score: 0.002,
        evidence: { ...answer.environment().evidence, eligible: 10, passes: 7, failures: 0, streak: 3, streakSha: "c".repeat(40) } })] });
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? tests("1", [broken]) : undefined);
    await open();
    await screen.findByRole("link", { name: "broke" });
    expect(within(row("broke")).getByText("3 failed, 7 passed")).toBeTruthy();
    expect(screen.getByText("Repeated failures on recent commits.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("fails every time");
  });
});

describe("more branches than are listed", () => {
  const api = () => fakeApi(({ url }) => {
    if (url.pathname.endsWith("/branches")) return { ...answer.branches("1", ["main", "dev"]), truncated: true };
    const branch = url.searchParams.get("branch")!;
    return branch === "nope" ? tests("1", [], { branch }, { lastUploadAt: null }) : tests("1", [branch === "main" ? flaky : stable], { branch });
  });
  const enter = (name: string) => {
    fireEvent.change(screen.getByRole("textbox", { name: "Branch name" }), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Open branch" }));
  };

  it("says so and opens one by name", async () => {
    api();
    await open();
    await screen.findByRole("link", { name: "retries" });
    expect(screen.getByText(/Only the 2 most recently uploaded branches are listed/)).toBeTruthy();
    enter("release/1.x");
    await screen.findByRole("link", { name: "adds" });
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Branch" }).value).toBe("release/1.x");
  });

  it("asks nothing for an invalid name, and says when there is no such branch", async () => {
    const { calls } = api();
    await open();
    await screen.findByRole("link", { name: "retries" });
    const before = calls.length;
    enter("   ");
    expect(screen.getByRole("alert").textContent).toMatch(/at most 256/);
    expect(calls).toHaveLength(before);
    enter("nope");
    expect(await screen.findByText("No reports for branch nope.")).toBeTruthy();
    expect(screen.getByText("No uploads are stored for this branch.")).toBeTruthy();
  });

  it("offers no name entry when the list is complete", async () => {
    fakeApi(({ url }) => url.pathname.endsWith("/tests") ? tests("1", [flaky]) : undefined);
    await open();
    await screen.findByRole("link", { name: "retries" });
    expect(screen.queryByRole("textbox", { name: "Branch name" })).toBeNull();
  });
});
