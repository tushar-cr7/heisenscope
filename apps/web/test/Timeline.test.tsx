import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import * as answer from "./support/answers";
import { fakeApi } from "./support/api";

const { detail, environment, execution, history, standing, test, tests, testId, scopeId } = answer;

beforeEach(() => { window.location.hash = `#/?repo=1&branch=main&test=${testId(1)}&scope=${scopeId(1)}`; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function open(timeline: (environmentId: string) => object, environments = [environment({ id: "e1" })]) {
  const api = fakeApi(({ url }) => url.pathname.endsWith("/history") ? timeline(url.searchParams.get("environment")!)
    : url.pathname.endsWith(`/tests/${testId(1)}`) ? test("1", 1, "retries", [detail({ environments })])
    : url.pathname.endsWith("/tests") ? tests("1", [standing(1, "retries")]) : undefined);
  render(<App apiUrl="http://api.test" />);
  fireEvent.change(screen.getByLabelText("Read token"), { target: { value: answer.token("a") } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  return api;
}
const panel = () => screen.findByRole("region", { name: "Run by run" });

describe("execution timeline", () => {
  // Commit a: pass, fail, pass (two flips). Commit b: fail, fail. Commit c: pass, and one left out.
  const stored = history([
    execution("a", "p", 1), execution("a", "f", 2), execution("a", "p", 3), execution("b", "f", 4), execution("b", "f", 5),
    execution("c", "p", 6), execution("c", "f", 7, { excluded: "CANCELLED" }),
  ]);

  it("groups stored executions by commit and counts flips within a commit only", async () => {
    await open(() => stored);
    const region = await panel();
    expect(await within(region).findByText("6 counted executions on 3 commits. 1 commit has both outcomes, with 2 flips.")).toBeTruthy();
    const commits = within(region).getAllByRole("list", { name: /^Commit / });
    expect(commits.map(list => [list.getAttribute("aria-label"), within(list).getAllByRole("listitem").length])).toEqual([
      ["Commit aaaaaaa, passed and failed", 3], ["Commit bbbbbbb", 2], ["Commit ccccccc", 2],
    ]);
    expect(within(commits[2]!).getAllByRole("listitem")[1]!.textContent).toMatch(/Failed, not counted: job cancelled/);
  });

  it("offers the same executions as a table, newest first", async () => {
    await open(() => stored);
    const region = await panel();
    fireEvent.click(await within(region).findByText("Show as a table"));
    const rows = within(within(region).getByRole("table")).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(7);
    expect(rows[0]!.textContent).toMatch(/ccccccc.*7.*Failed.*No: job cancelled/);
  });

  it("asks for the environment shown, and says when older runs or unscored reports exist", async () => {
    const api = await open(id => history([execution("a", "p", 1)], { environmentId: id, truncated: true, pendingUploads: 2 }),
      [environment({ id: "e1" }), environment({ id: "e2", variant: "windows", deciding: false })]);
    const region = await panel();
    await within(region).findByText(/1 counted execution on 1 commit/);
    expect(within(region).getByText(/Older executions are not shown/)).toBeTruthy();
    expect(within(region).getByText(/2 uploads are not scored yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "windows" }));
    await within(await panel()).findByText(/1 counted execution on 1 commit/);
    expect(api.waiting("/history").map(call => call.url.searchParams.get("environment"))).toEqual(["e1", "e2"]);
  });

  it("states a failure to read it without hiding the rest of the page", async () => {
    await open(() => ({ status: 503, code: "UNAVAILABLE" }));
    const region = await panel();
    expect((await within(region).findByRole("alert")).textContent).toContain("could not be read");
    expect(screen.getByRole("region", { name: "Evidence from linux" })).toBeTruthy();
  });

  it("never shows another environment's runs", async () => {
    await open(() => history([execution("a", "p", 1)], { environmentId: "somebody-else" }));
    expect((await within(await panel()).findByRole("alert")).textContent).toContain("cannot use safely");
  });
});
