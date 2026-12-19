import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config.js";

describe("parseEnv", () => {
  it("defaults to local development settings", () => {
    expect(parseEnv({})).toMatchObject({
      HOST: "127.0.0.1",
      PORT: 3000,
      CORS_ORIGINS: ["http://localhost:5173", "http://127.0.0.1:5173"],
    });
    expect(parseEnv({ MONGODB_URI: "" }).MONGODB_URI).toBeUndefined();
  });

  it("accepts a valid custom configuration", () => {
    expect(parseEnv({
      HOST: "0.0.0.0",
      PORT: "8080",
      CORS_ORIGINS: "https://example.com, http://localhost:4173",
      MONGODB_URI: "mongodb://127.0.0.1:27017/heisenscope",
    })).toEqual({
      HOST: "0.0.0.0",
      PORT: 8080,
      CORS_ORIGINS: ["https://example.com", "http://localhost:4173"],
      MONGODB_URI: "mongodb://127.0.0.1:27017/heisenscope",
    });
  });

  it("defaults to all interfaces and a closed CORS allowlist in production", () => {
    expect(parseEnv({ NODE_ENV: "production" })).toMatchObject({
      HOST: "0.0.0.0",
      PORT: 3000,
      CORS_ORIGINS: [],
    });
  });

  it("supports explicit production host and CORS overrides", () => {
    expect(parseEnv({
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      CORS_ORIGINS: "https://heisenscope.example.com",
    })).toMatchObject({
      HOST: "127.0.0.1",
      CORS_ORIGINS: ["https://heisenscope.example.com"],
    });
  });

  it.each([
    ["PORT", "0"],
    ["PORT", "65536"],
    ["PORT", "not-a-number"],
    ["CORS_ORIGINS", "*"],
    ["CORS_ORIGINS", "https://example.com/path"],
    ["MONGODB_URI", "https://example.com"],
    ["HOST", ""],
  ])("rejects invalid %s", (field, value) => {
    expect(() => parseEnv({ [field]: value })).toThrow(field);
  });

  it("does not expose a rejected credential-like input", () => {
    const input = "invalid://example-user:example-password@localhost";
    expect(() => parseEnv({ MONGODB_URI: input })).toThrow(
      /^Invalid environment configuration: MONGODB_URI$/,
    );
  });
});
