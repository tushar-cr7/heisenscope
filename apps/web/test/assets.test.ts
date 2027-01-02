/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const web = resolve(import.meta.dirname, ".."), read = (path: string) => readFileSync(resolve(web, path), "utf8");
const files = (readdirSync(resolve(web, "src"), { recursive: true }) as string[]).filter(name => /\.(css|tsx?)$/.test(name)).map(name => `src/${name}`);

/** The public demo is served with `default-src 'self'` and `connect-src 'none'`. Whatever that blocks would be missing there only. */
describe("the demo's security policy", () => {
  it("is not in the way of any style, font, picture or script", () => {
    expect(files.length).toBeGreaterThan(15);
    for (const name of files.filter(name => name.endsWith(".css"))) {
      const addresses = [...read(name).matchAll(/url\(\s*["']?([^"')]+)|@import\s+["']([^"']+)/g)].map(match => match[1] ?? match[2]);
      for (const address of addresses) expect(address, name).toMatch(/^\.\.?\//);
    }
    for (const name of files) expect(read(name), name).not.toMatch(/data:(image|font)|dangerouslySetInnerHTML|localStorage|sessionStorage/);
    const page = read("index.html");
    expect(page).not.toMatch(/<style|<script(?![^>]*\bsrc="\/)|https?:/);
    expect(read("vite.config.ts")).toContain("assetsInlineLimit: 0"); // small files would become data: addresses
  });

  it("is as strict for the dashboard, which may also reach its API", () => {
    const { headers } = JSON.parse(read("../../vercel.json")) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
    expect(headers.map(rule => rule.source)).toEqual(["/(.*)"]);
    const policy = headers[0]!.headers.find(header => header.key === "Content-Security-Policy")!.value;
    const rules = new Map(policy.split("; ").map(rule => [rule.split(" ")[0], rule.split(" ").slice(1)]));
    expect(rules.get("default-src")).toEqual(["'self'"]);
    expect(rules.get("frame-ancestors")).toEqual(["'none'"]);
    expect(rules.get("connect-src")).toEqual([expect.stringMatching(/^https:\/\/[a-z0-9.-]+$/)]); // one exact address
    expect(policy).not.toMatch(/unsafe|\*|data:/);
  });

  it("covers fonts that come with their license", () => {
    const fonts = readdirSync(resolve(web, "src/fonts"));
    expect(fonts.filter(name => name.endsWith(".woff2"))).toHaveLength(3);
    expect(read("src/fonts/OFL.txt")).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/i);
  });
});
