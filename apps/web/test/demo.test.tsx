import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { demoConnection, demoReader, recordedAt } from "../src/demo/reader";
import recording from "../src/demo/recording.json";
import { branches, diagnosis, history, quarantine, quarantines, repositories, test, tests } from "../src/resources";

const socket = "reconnects after a dropped connection", retry = "backs off between attempts";
const network = vi.fn(() => Promise.reject(new Error("The demo must not use the network")));

beforeEach(() => { window.location.hash = ""; vi.stubGlobal("fetch", network); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); network.mockClear(); });

const open = () => render(<App apiUrl="" demo={{ connection: demoConnection, recordedAt }} />);

describe("demo", () => {
  it("shows the recorded repository, clearly marked, without any request or credential", async () => {
    open();
    await screen.findByRole("link", { name: socket });
    expect(screen.getByRole("note").textContent).toMatch(/Demo with synthetic data.*Nothing here comes from a real repository/);
    expect(screen.getByRole("link", { name: "Exit demo" }).getAttribute("href")).toBe(window.location.pathname);
    expect(screen.queryByRole("button", { name: /Add repository|Disconnect/ })).toBeNull();
    expect(screen.queryByLabelText(/token/i)).toBeNull();
    expect(network).not.toHaveBeenCalled();
  });

  it("opens a test with its timeline, quarantine history and hypotheses, and offers no controls", async () => {
    open();
    fireEvent.click((await screen.findAllByRole("link", { name: retry }))[0]!);
    const timeline = await screen.findByRole("region", { name: "Run by run" });
    expect(await within(timeline).findByText(/counted executions on \d+ commits\. \d+ commits have both outcomes/)).toBeTruthy();
    const quarantinePanel = screen.getByRole("region", { name: "Quarantine" });
    await within(quarantinePanel).findByText("In effect");
    expect(quarantinePanel.querySelector(".panel-state strong")!.textContent).toBe("Quarantined");
    expect(within(quarantinePanel).getByText(/Times out under load/)).toBeTruthy();
    const why = screen.getByRole("region", { name: "Why it might be flaky" });
    expect(await within(why).findByText("Timing or a race")).toBeTruthy();
    expect(within(why).getByText("The demo asks no language model.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Unlock|Ask the language model/ })).toBeNull();
    expect(screen.getAllByText("Controls are switched off in the demo.").length).toBe(1);
    expect(network).not.toHaveBeenCalled();
  });

  it("filters the list the way the server does", async () => {
    window.location.hash = "#/?repo=410001&branch=main&label=flaky";
    open();
    await screen.findByRole("link", { name: socket });
    expect(screen.getByText("2 of 2 shown")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "adds line items" })).toBeNull();
  });

  it("holds only answers the dashboard accepts, and no token or address", async () => {
    const kind = (path: string) => path === "/v1/repositories" ? repositories : path.endsWith("/branches") ? branches : path.endsWith("/tests") ? tests
      : path.endsWith("/quarantines") ? quarantines : path.endsWith("/quarantine") ? quarantine : path.endsWith("/diagnosis") ? diagnosis : path.endsWith("/history") ? history : test;
    const addresses = Object.keys(recording.answers);
    expect(addresses.length).toBeGreaterThan(50);
    for (const address of addresses) {
      await expect(demoReader.read(address, kind(address.split("?")[0]!) as typeof test, new AbortController().signal)).resolves.toBeTruthy();
    }
    expect(JSON.stringify(recording)).not.toMatch(/hs[crm]_[A-Za-z0-9_-]{20,}|https?:\/\/|"model":\{/);
    expect(network).not.toHaveBeenCalled();
  });
});
