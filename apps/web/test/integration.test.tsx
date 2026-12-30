/// <reference types="node" />
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

const uri = process.env.MONGODB_TEST_URI;
if (!uri && process.env.CI && process.env.CI !== "false") throw new Error("CI requires MONGODB_TEST_URI");

/** The real application against the real API, over HTTP: ingestion, the scoring processor, MongoDB
 * and the read API run in another process. Only the queue is a stand-in (see dashboard-server.ts). */
describe.skipIf(!uri)("dashboard against the API", () => {
  let server: ChildProcessWithoutNullStreams, lines: AsyncIterator<string>;
  let ready: { url: string; repositories: { repository: string; readToken: string; manageToken: string }[] };
  const answer = async () => JSON.parse((await lines.next()).value as string) as Record<string, unknown>;
  async function command(name: string) {
    server.stdin.write(name + "\n");
    expect(await answer()).toMatchObject({ event: name, ok: true });
  }

  beforeAll(async () => {
    const api = resolve(import.meta.dirname, "../../api");
    server = spawn(process.execPath, ["--import", "tsx", "test/dashboard-server.ts", "--port", "0", "--json"], { cwd: api });
    server.stderr.pipe(process.stderr);
    lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    ready = await answer() as typeof ready;
  }, 60_000);
  afterAll(async () => {
    if (server.exitCode !== null) return;
    const exited = new Promise(done => server.once("exit", done));
    server.stdin.end("quit\n");
    await exited;
  }, 30_000);
  afterEach(cleanup);

  const total = (name: string) => screen.getAllByRole("link").find(link => link.classList.contains("total") && link.textContent?.startsWith(name))!.querySelector(".total-value")!.textContent;
  const totals = () => Object.fromEntries(["Broken", "Flaky", "Unknown", "Stable", "Pending", "Incomplete", "Historical", "Unavailable"].map(name => [name, Number(total(name))]));
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  function connect(index: number) {
    fireEvent.change(screen.getByLabelText("Read token"), { target: { value: ready.repositories[index]!.readToken } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  }
  const settled = { Broken: 1, Flaky: 2, Unknown: 4, Stable: 11, Pending: 0, Incomplete: 1, Historical: 2, Unavailable: 0 };
  const socket = "reconnects after a dropped connection";

  it("follows a report from ingestion through pending and scoring to a new label", async () => {
    render(<App apiUrl={ready.url} />);
    connect(0);
    await screen.findByRole("link", { name: socket }, { timeout: 5_000 });
    expect(totals()).toEqual(settled);

    fireEvent.click(screen.getByRole("link", { name: socket }));
    const decision = await screen.findByRole("region", { name: "Current label" });
    expect(within(decision).getByText("Flaky")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Current environments" })).getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("42: 28 passed, 14 failed")).toBeTruthy();

    // A newer report from another environment arrives. Nothing keeps its label until it is scored.
    await command("report");
    refresh();
    const waiting = await screen.findByRole("region", { name: "No current label" });
    expect(within(waiting).getByText("Pending")).toBeTruthy();
    expect(within(waiting).getByText("Not eligible")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: /All tests on main/ }));
    await screen.findByText(/1 upload waiting to be scored/);
    expect(totals()).toEqual({ ...settled, Broken: 0, Flaky: 0, Unknown: 0, Stable: 0, Pending: 18 });

    // Scored: one pass in a new environment is not enough to decide anything.
    await command("score");
    refresh();
    await screen.findByText("All uploads are scored.");
    expect(totals()).toEqual({ ...settled, Broken: 0, Flaky: 0, Unknown: 18, Stable: 0 });

    // The usual environments run again and pass, the broken test included.
    await command("passing");
    refresh();
    await screen.findByText(/2 uploads waiting to be scored/);
    await command("score");
    refresh();
    await screen.findByText("All uploads are scored.");
    expect(totals()).toEqual({ ...settled, Broken: 0, Stable: 12 });
    expect(within(screen.getByRole("link", { name: socket }).closest("tr")!).getByText("Flaky")).toBeTruthy();
  }, 30_000);

  it("keeps repositories apart while switching quickly", async () => {
    window.location.hash = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<App apiUrl={ready.url} />);
    connect(0);
    fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    connect(1);
    const repository = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Repository" });
    const [first, second] = [...repository.options].map(option => option.value);
    for (const value of [first!, second!, first!, second!]) fireEvent.change(repository, { target: { value } });
    await screen.findByRole("link", { name: "locks the account row" }, { timeout: 5_000 });
    expect(screen.queryByRole("link", { name: socket })).toBeNull();
    await waitFor(() => expect(totals()).toMatchObject({ Flaky: 1, Stable: 2 }));
    for (const [url] of fetchSpy.mock.calls) expect(String(url)).not.toMatch(/hsr_/);
    fetchSpy.mockRestore();
  }, 30_000);

  it("takes a quarantine from decision to release, and a hypothesis from the rules to a model", async () => {
    window.location.hash = "";
    const name = "backs off between attempts";
    render(<App apiUrl={ready.url} />);
    connect(0);
    fireEvent.click(await screen.findByRole("link", { name }, { timeout: 5_000 }));
    const cause = await screen.findByRole("region", { name: "Why it might be flaky" });
    await within(cause).findByText("Timing or a race");
    expect(cause.textContent).toContain("Test timed out in 5000ms");
    const label = screen.getByRole("region", { name: "Current label" }).textContent;

    const region = screen.getByRole("region", { name: "Quarantine" });
    fireEvent.click(await within(region).findByRole("button", { name: "Unlock controls" }));
    fireEvent.change(within(region).getByLabelText("Management token"), { target: { value: ready.repositories[0]!.manageToken } });
    fireEvent.click(within(region).getByRole("button", { name: "Unlock" }));
    fireEvent.change(await within(region).findByLabelText("Reason for the quarantine"), { target: { value: "Races with the payment stub." } });
    fireEvent.click(within(region).getByRole("button", { name: "Quarantine this test" }));
    await within(region).findByLabelText("Reason for the release");
    expect(region.textContent).toMatch(/In effect.*Quarantined by Demo Operator/s);

    fireEvent.click(await within(cause).findByRole("button", { name: "Ask the language model" }));
    await within(cause).findByText(/demo, canned answer, not a language model/);
    expect(screen.getByRole("region", { name: "Current label" }).textContent).toBe(label); // neither changed the label or the score

    // New evidence suspends the quarantine until it is scored. The decision stays.
    await command("report");
    refresh();
    await within(region).findByText("Paused");
    await command("score");
    refresh();
    await within(region).findByText("Not in effect"); // the new environment has too few runs to decide

    fireEvent.click(screen.getByRole("link", { name: /All tests on main/ }));
    const list = (await screen.findByRole("heading", { name: /Quarantined by an operator/ })).closest("details")!;
    expect(list.textContent).toContain(name);
    fireEvent.click(within(list).getByRole("link", { name }));
    const again = await screen.findByRole("region", { name: "Quarantine" });
    fireEvent.change(await within(again).findByLabelText("Reason for the release"), { target: { value: "The stub waits now." } });
    fireEvent.click(within(again).getByRole("button", { name: "Release from quarantine" }));
    await within(again).findByText("Not quarantined");
    expect(within(again).getAllByRole("listitem").length).toBeGreaterThanOrEqual(2);
  }, 30_000);
});
