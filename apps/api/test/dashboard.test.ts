import request from "supertest";
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { DashboardBoundary } from "../src/dashboard/service.js";
import { IngestError } from "../src/ingest/errors.js";
import { IngestLimits } from "../src/ingest/limits.js";
import { issueToken } from "../src/ingest/auth.js";

const repo = { _id: new ObjectId(), githubRepoId: "123", owner: "octo", name: "shop" };
const reader = "Bearer " + issueToken(new Date(), "hsr_").plaintext;
const tests = "/v1/repositories/123/tests";

function boundary(more: Partial<DashboardBoundary> = {}) {
  return {
    authenticate: vi.fn<DashboardBoundary["authenticate"]>().mockResolvedValue(repo),
    branches: vi.fn<DashboardBoundary["branches"]>(), tests: vi.fn<DashboardBoundary["tests"]>().mockResolvedValue({} as never),
    test: vi.fn<DashboardBoundary["test"]>(), history: vi.fn<DashboardBoundary["history"]>(), ...more,
  };
}
const app = (dashboard?: DashboardBoundary, dashboardLimits?: IngestLimits) =>
  createApp({ corsOrigins: ["http://127.0.0.1:5173"], ...(dashboard && { dashboard }), ...(dashboardLimits && { dashboardLimits }) });
const get = (path: string, service = boundary(), token = reader) => request(app(service)).get(path).set("Authorization", token);

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("dashboard API boundary", () => {
  it.each([undefined, "Bearer nonsense", "Basic " + reader.slice(7), "Bearer " + issueToken().plaintext])(
    "refuses anything but a read token before touching the database (%#)", async (header) => {
      const service = boundary();
      const call = request(app(service)).get(tests + "?branch=main");
      const response = await (header ? call.set("Authorization", header) : call);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized.", code: "UNAUTHORIZED" });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(service.authenticate).not.toHaveBeenCalled();
    });

  it("does not accept a token in the address", async () => {
    await request(app(boundary())).get(`${tests}?branch=main&token=${reader.slice(7)}`).expect(401);
    const response = await get(`${tests}?branch=main&token=${reader.slice(7)}`);
    expect(response.status).toBe(400);
    expect(response.text).not.toContain(reader.slice(7));
  });

  it("remembers an unknown token instead of asking again", async () => {
    const service = boundary({ authenticate: vi.fn<DashboardBoundary["authenticate"]>().mockResolvedValue(null) });
    const server = app(service);
    for (let i = 0; i < 3; i++) await request(server).get(tests + "?branch=main").set("Authorization", reader).expect(401);
    expect(service.authenticate).toHaveBeenCalledOnce();
  });

  it.each(["456", "0", "abc", "123%20"])("answers 404 for a repository the token does not cover (%s)", async (id) => {
    const service = boundary();
    const response = await get(`/v1/repositories/${id}/tests?branch=main`, service);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Not found.", code: "NOT_FOUND" });
    expect(service.tests).not.toHaveBeenCalled();
  });

  it.each([
    ["", "branch"], ["?branch=", "branch"], ["?branch=main&branch=dev", "branch"], ["?branch[$ne]=x", "(unknown)"],
    [`?branch=${"b".repeat(257)}`, "branch"], ["?branch=main&status=ok", "status"], ["?branch=main&classification=FLAKY", "classification"],
    ["?branch=main&limit=0", "limit"], ["?branch=main&limit=101", "limit"], ["?branch=main&limit=1.5", "limit"], ["?branch=main&limit=-1", "limit"],
    ["?branch=main&after=", "after"], [`?branch=main&after=${"a".repeat(2049)}`, "after"], ["?branch=main&sort=name", "(unknown)"],
  ])("rejects invalid parameters: %s", async (query, parameter) => {
    const service = boundary();
    const response = await get(tests + query, service);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "INVALID_REQUEST", parameters: expect.arrayContaining([parameter]) });
    expect(service.tests).not.toHaveBeenCalled();
  });

  it.each(["/v1/repositories", "/v1/repositories/123/branches"])("takes no parameters on %s", async (path) => {
    const service = boundary({ branches: vi.fn<DashboardBoundary["branches"]>().mockResolvedValue({} as never) });
    for (const query of ["?x=1", "?x=1&x=2", "?branch=main", "?sort", "?=x", "?a[b]=c", "?__proto__=1", "?constructor=1"]) {
      const response = await get(path + query, service);
      expect([query, response.status, response.body.code]).toEqual([query, 400, "INVALID_REQUEST"]);
    }
    expect(service.branches).not.toHaveBeenCalled();
    await get(path, service).expect(200);
    await get(path, service, "Bearer " + issueToken(new Date(), "hsr_").plaintext).expect(200);
  });

  it.each(["?branch=main&scope=abc", "?branch=main&scope=" + "0".repeat(16) + "&scope=" + "1".repeat(16), "?branch=main&after=a&after=b", "?branch=main&limit=1"])(
    "rejects invalid test parameters: %s", async (query) => {
      const service = boundary();
      await get(`${tests}/${"0".repeat(32)}${query}`, service).expect(400);
      expect(service.test).not.toHaveBeenCalled();
    });

  it("passes validated parameters on, with a default page size", async () => {
    const service = boundary();
    await get(tests + "?branch=feature%2Fa%20b&status=current&classification=flaky", service).expect(200);
    expect(service.tests).toHaveBeenCalledWith(repo, { branch: "feature/a b", status: "current", classification: "flaky", limit: 50 });
  });

  it("does not reveal internal errors, and marks temporary ones as such", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = (error: Error) => get(tests + "?branch=main", boundary({ tests: vi.fn<DashboardBoundary["tests"]>().mockRejectedValue(error) }));
    const internal = await failing(new Error("mongodb://user:secret@host"));
    expect(internal.status).toBe(500);
    expect(internal.body).toEqual({ error: "Internal server error.", code: "INTERNAL_ERROR" });
    const database = await failing(new IngestError("DATABASE_ERROR"));
    expect(database.body).toEqual(internal.body);
    const busy = await failing(new IngestError("UNAVAILABLE", undefined, 5));
    expect(busy.status).toBe(503);
    expect(busy.headers["retry-after"]).toBe("5");
    await request(app()).get(tests).set("Authorization", reader).expect(503);
  });

  it("limits requests per repository", async () => {
    const server = app(boundary(), new IngestLimits(undefined, 2));
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await request(server).get("/v1/repositories").set("Authorization", reader)).status);
    expect(statuses).toEqual([200, 200, 429]);
  });

  it("lets a burst wait its turn, and refuses only when nothing becomes free", async () => {
    vi.useFakeTimers({ toFake: ["performance"], shouldAdvanceTime: true });
    const finish: (() => void)[] = [];
    const server = app(boundary({ tests: vi.fn<DashboardBoundary["tests"]>().mockImplementation(() => new Promise(resolve => { finish.push(() => resolve({} as never)); })) }));
    const burst = Array.from({ length: 12 }, () => request(server).get(tests + "?branch=main").set("Authorization", reader).then(response => response.status));
    await vi.waitFor(() => expect(finish).toHaveLength(4)); // never more than four at once
    for (let done = 0; done < 12; done++) await vi.waitFor(() => { expect(finish.length).toBeGreaterThan(done); finish[done]!(); });
    expect(await Promise.all(burst)).toEqual(Array(12).fill(200));

    const stuck = Array.from({ length: 5 }, () => request(server).get(tests + "?branch=main").set("Authorization", reader).then(response => response.status));
    await vi.waitFor(() => expect(finish).toHaveLength(16));
    vi.advanceTimersByTime(2_000);
    expect(await Promise.race(stuck)).toBe(503);
    finish.slice(12).forEach(done => done());
    expect((await Promise.all(stuck)).sort()).toEqual([200, 200, 200, 200, 503]);
  });

  it("answers cross-origin preflight and writes nothing", async () => {
    const preflight = await request(app(boundary())).options(tests).set("Origin", "http://127.0.0.1:5173")
      .set("Access-Control-Request-Method", "GET").set("Access-Control-Request-Headers", "authorization");
    expect(preflight.headers["access-control-allow-headers"]).toBe("authorization");
    for (const method of ["post", "put", "patch", "delete"] as const) {
      await request(app(boundary()))[method](tests).set("Authorization", reader).expect(404);
    }
  });
});

describe("parameter count", () => {
  it.each([
    ["a repeated field after 1,000 separators", "?branch=main" + "&".repeat(1000) + "branch=other"],
    ["an unknown field after 1,000 separators", "?branch=main" + "&".repeat(1000) + "sort=name"],
    ["more fields than any route has", "?branch=main" + "&".repeat(16)],
  ])("refuses %s", async (_case, query) => {
    const service = boundary({ branches: vi.fn<DashboardBoundary["branches"]>() });
    for (const path of [tests, `${tests}/${"0".repeat(32)}`, "/v1/repositories", "/v1/repositories/123/branches"]) {
      const response = await get(path + query, service);
      expect([path, response.status, response.body.code]).toEqual([path, 400, "INVALID_REQUEST"]);
    }
    for (const call of [service.tests, service.test, service.branches]) expect(call).not.toHaveBeenCalled();
  });
});
