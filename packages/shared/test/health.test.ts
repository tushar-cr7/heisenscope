import { describe, expect, it } from "vitest";
import { isHealthResponse } from "../src/index.js";

describe("isHealthResponse", () => {
  it("accepts the API health response", () => {
    expect(isHealthResponse({ status: "ok", service: "heisenscope-api" })).toBe(true);
  });

  it.each([
    null,
    "ok",
    [],
    {},
    { status: "ok" },
    { status: "down", service: "heisenscope-api" },
    { status: "ok", service: "other-service" },
  ])("rejects an invalid response (%j)", (value) => {
    expect(isHealthResponse(value)).toBe(false);
  });
});
