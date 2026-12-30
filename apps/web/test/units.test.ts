import { describe, expect, it } from "vitest";
import { href, parseRoute } from "../src/route";
import { ago, environmentName, percent, score } from "../src/wording";

describe("addresses", () => {
  it("survive a round trip with any branch name", () => {
    const route = { repo: "1", branch: "feature/a b&c=d#é", status: "pending", classification: "flaky", after: "x.y", test: "a".repeat(32), scope: "b".repeat(16) } as const;
    expect(parseRoute(href(route))).toEqual(route);
  });
  it("drop what is not valid", () => {
    expect(parseRoute("#/?repo=../x&status=ok&label=FLAKY&test=1&branch=")).toEqual({});
    // A scope that cannot be read is still a request for one. The page says so instead of choosing another.
    expect(parseRoute("#/?scope=zz")).toEqual({ scope: "zz" });
    for (const query of ["scope=", "scope", "scope=" + "a".repeat(16) + "&scope=" + "b".repeat(16)]) {
      const route = parseRoute("#/?" + query);
      expect(route).toEqual({ scope: "invalid" });
      expect(parseRoute(href(route))).toEqual(route);
    }
    expect(parseRoute("")).toEqual({});
  });
});

describe("numbers", () => {
  it("never round to certainty", () => {
    expect([0, 0.0004, 0.0311, 0.95, 0.99996, 1].map(score)).toEqual(["<0.001", "<0.001", "0.031", "0.950", ">0.999", ">0.999"]);
    expect([0, 0.0002, 0.333, 0.9995, 1].map(percent)).toEqual(["0.0%", "<0.1%", "33.3%", ">99.9%", "100.0%"]);
  });
  it("measure age against the server's clock", () => {
    const asOf = "2026-12-26T12:00:00.000Z";
    expect(["2026-12-26T12:05:00.000Z", "2026-12-26T11:18:00.000Z", "2026-12-25T12:00:00.000Z", "2026-12-04T12:00:00.000Z"].map(time => ago(time, asOf)))
      .toEqual(["just now", "42 min ago", "24 h ago", "22 days ago"]);
  });
  it("shorten the Action's environment digest and nothing else", () => {
    expect([`env-v1/${"263edd9e".repeat(4)}`, "linux-node24", ""].map(environmentName)).toEqual(["env 263edd9e", "linux-node24", "Not reported"]);
  });
});
