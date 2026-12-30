import { describe, expect, it } from "vitest";
import { resolveApiUrl } from "../src/api-config";

describe("API configuration", () => {
  it("uses localhost only when development is enabled and no URL is supplied", () => {
    expect(resolveApiUrl(undefined, true)).toBe("http://127.0.0.1:3000");
  });

  it.each([undefined, "", "  "])("requires an explicit production URL (%s)", (value) => {
    expect(() => resolveApiUrl(value, false)).toThrow(/Set VITE_API_URL/);
  });

  it("accepts and normalizes an explicit production URL or local test URL", () => {
    expect(resolveApiUrl("https://api.example.com/", false)).toBe("https://api.example.com");
    expect(resolveApiUrl("http://127.0.0.1:3000", false)).toBe("http://127.0.0.1:3000");
  });

  it.each(["http://api.example.com", "http://localhost.example.com", "http://10.0.0.5:3000"])("never sends a read token to %s unencrypted", (value) => {
    expect(() => resolveApiUrl(value, false)).toThrow(/VITE_API_URL must use HTTPS/);
    expect(() => resolveApiUrl(value, true)).toThrow(/VITE_API_URL must use HTTPS/);
  });

  it.each(["/api", "ftp://example.com", "https://example.com?token=example"])(
    "rejects an invalid base URL (%s)",
    (value) => {
      expect(() => resolveApiUrl(value, false)).toThrow(/VITE_API_URL must be/);
    },
  );
});
