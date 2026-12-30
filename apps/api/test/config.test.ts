import { readFileSync } from "node:fs";
import { parseEnv as parse } from "node:util";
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
      SCORING_QUEUE_PREFIX: "staging",
    })).toEqual({
      HOST: "0.0.0.0",
      PORT: 8080,
      CORS_ORIGINS: ["https://example.com", "http://localhost:4173"],
      MONGODB_URI: "mongodb://127.0.0.1:27017/heisenscope",
      SCORING_QUEUE_PREFIX: "staging",
      LLM_DAILY_CALLS: 50,
      LLM_PROVIDERS: [],
    });
  });

  it("accepts only queue prefixes that cannot reach other Redis keys", () => {
    expect(parseEnv({}).SCORING_QUEUE_PREFIX).toBe("heisenscope");
    for (const value of ["", "a:b", "a*", "x".repeat(65)]) {
      expect(() => parseEnv({ SCORING_QUEUE_PREFIX: value })).toThrow("SCORING_QUEUE_PREFIX");
    }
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
    ["MONGODB_URI", "mongodb://127.0.0.1:27017"],
    ["MONGODB_URI", "mongodb+srv://example.invalid/?retryWrites=true"],
    ["MONGODB_URI", "mongodb://localhost/admin"],
    ["REDIS_URL", "http://127.0.0.1:6379"],
    ["REDIS_URL", "redis://"],
    ["REDIS_URL", "redis://127.0.0.1:6379/not-a-number"],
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

  it.each(["redis://127.0.0.1:6379", "redis://127.0.0.1:6379/2", "rediss://default:pass@redis.example.invalid:6380"])("accepts a Redis URL", value => {
    expect(parseEnv({ REDIS_URL: value }).REDIS_URL).toBe(value);
  });

  it("treats an empty REDIS_URL as unset and never prints a rejected one", () => {
    expect(parseEnv({ REDIS_URL: "" }).REDIS_URL).toBeUndefined();
    expect(() => parseEnv({ REDIS_URL: "tcp://default:example-password@localhost" })).toThrow(
      /^Invalid environment configuration: REDIS_URL$/,
    );
  });

  describe("in production", () => {
    const atlas = "mongodb+srv://app:p4ss@cluster.example.net/heisenscope";
    const production = (env: Record<string, string>) => () => parseEnv({ NODE_ENV: "production", ...env });

    it("accepts Atlas, a private or encrypted Redis, and HTTPS origins", () => {
      for (const env of [
        { MONGODB_URI: atlas },
        { MONGODB_URI: "mongodb://app:p4ss@a.example.net:27017,b.example.net:27017/heisenscope?tls=true&replicaSet=rs" },
        { REDIS_URL: "redis://default:p4ss@redis.railway.internal:6379" },
        { REDIS_URL: "rediss://default:p4ss@redis.example.net:6380" },
        { CORS_ORIGINS: "https://heisenscope.example.com" },
        // A production build that runs on one computer.
        { MONGODB_URI: "mongodb://127.0.0.1:27017/heisenscope", REDIS_URL: "redis://localhost:6379" },
      ]) expect(production(env)).not.toThrow();
    });

    it.each([
      ["MONGODB_URI", "mongodb://app:p4ss@db.example.net/heisenscope"],
      ["MONGODB_URI", "mongodb://app:p4ss@127.0.0.1,db.example.net/heisenscope"],
      ["MONGODB_URI", atlas + "?tls=false"],
      ["MONGODB_URI", atlas + "?ssl=false"],
      ["MONGODB_URI", atlas + "?tlsAllowInvalidCertificates=true"],
      ["MONGODB_URI", atlas + "?tlsinsecure=true"],
      ["MONGODB_URI", "mongodb+srv://cluster.example.net/heisenscope"],
      ["REDIS_URL", "redis://default:p4ss@redis.example.net:6379"],
      ["REDIS_URL", "redis://redis.railway.internal:6379"],
      ["REDIS_URL", "rediss://redis.example.net:6379"],
      ["REDIS_URL", "redis://default:p4ss@redis.railway.internal.example.net:6379"],
      ["CORS_ORIGINS", "http://heisenscope.example.com"],
      ["CORS_ORIGINS", "https://heisenscope.example.com,http://localhost:5173"],
    ])("refuses %s when it would send credentials or data unprotected", (field, value) => {
      expect(production({ [field]: value })).toThrow(new RegExp(`^Invalid environment configuration: ${field}$`));
      expect(() => parseEnv({ [field]: value })).not.toThrow();
    });

    it.each(["api", "worker"])("accepts the settings that the template for the %s describes", name => {
      const env = parse(readFileSync(new URL(`../../../deploy/${name}.env.example`, import.meta.url), "utf8")) as Record<string, string>;
      expect(env.REDIS_URL).toBe("${{Redis.REDIS_URL}}"); // Railway replaces it. A real address would hold a password.
      expect(env.MONGODB_URI).toContain("://USER:PASSWORD@CLUSTER.example.");
      expect(parseEnv({ ...env, REDIS_URL: "redis://default:p4ss@redis.railway.internal:6379" })).toMatchObject({ HOST: "0.0.0.0" });
    });
  });
});
