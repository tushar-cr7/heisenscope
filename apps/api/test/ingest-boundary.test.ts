import { describe, expect, it, vi } from "vitest";
import { createGzip } from "node:zlib";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ObjectId, MongoNetworkError, MongoServerError } from "mongodb";
import request from "supertest";
import type { IngestResponse } from "@heisenscope/shared/ingest";
import { createApp } from "../src/app.js";
import { hashAuthorization, issueToken } from "../src/ingest/auth.js";
import { IngestError } from "../src/ingest/errors.js";
import { IngestLimits, StorageGuard, STORAGE_LIMIT_BYTES } from "../src/ingest/limits.js";
import type { IngestBoundary } from "../src/ingest/service.js";
import { verifyPublicRepository } from "../src/admin/github.js";
import { localTestUri } from "./test-db.js";
import { MongoClient } from "mongodb";
import { rawPost } from "./raw-http.js";
import { request as httpRequest } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { databaseOperation } from "../src/ingest/database-operation.js";

const repo = { _id: new ObjectId(), githubRepoId: "123", retentionDays: 90 as const };
const response: IngestResponse = {
  status: "stored", uploadId: "000000000000000000000001",
  evidence: "complete", totals: { tests: 1, passed: 1, failed: 0, skipped: 0 }, warnings: [],
};
function boundary(): IngestBoundary {
  return { authenticate: vi.fn(async () => repo), ingest: vi.fn(async () => response) };
}
const token = () => "Bearer " + issueToken().plaintext;

function incompleteUpload(server: Server, auth: string) {
  const port = (server.address() as AddressInfo).port;
  const req = httpRequest({
    hostname: "127.0.0.1", port, method: "POST", path: "/ingest",
    headers: { Authorization: auth, "Content-Type": "application/json", "Content-Length": "100" },
  });
  const status = new Promise<number>((resolve) => {
    req.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", () => resolve(0));
  });
  req.write("{");
  return { req, status };
}

describe("ingest HTTP boundary (mocked service)", () => {
  it("authenticates before expensive parsing and keeps unauthorized errors identical", async () => {
    const service = boundary();
    const app = createApp({ corsOrigins: [], ingest: service });
    const missing = await rawPost(app, Buffer.alloc(5_100_000, "x"));
    expect(missing.status).toBe(401);
    expect(service.authenticate).not.toHaveBeenCalled();
    expect(service.ingest).not.toHaveBeenCalled();
    const malformed = await request(app).post("/ingest").set("Authorization", "Bearer invalid").send("{");
    expect(malformed.body).toEqual(missing.body);
    vi.mocked(service.authenticate).mockResolvedValueOnce(null);
    const unknown = await request(app).post("/ingest").set("Authorization", token()).set("Content-Encoding", "gzip").send("malformed gzip");
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(missing.body);
    expect(service.ingest).not.toHaveBeenCalled();
  });

  it("provides the ingestion body limit and preserves other route limits", async () => {
    const service = boundary();
    const app = createApp({ corsOrigins: [], ingest: service });
    const auth = token();
    await request(app).post("/ingest").set("Authorization", auth).send({ data: "x".repeat(110_000) }).expect(201);
    await request(app).post("/missing").send({ data: "x".repeat(110_000) }).expect(413);
    await request(app).post("/ingest").set("Authorization", auth).send({ data: "x".repeat(5_000_000) })
      .expect(413, { error: "Request body too large.", code: "PAYLOAD_TOO_LARGE" });
    expect(service.ingest).toHaveBeenCalledTimes(1);
  });

  it.each([["text/plain", "identity"], ["application/json", "br"], ["application/json; charset=iso-8859-1", "identity"]])(
    "rejects unsupported type or encoding %s %s", async (type, encoding) => {
      const app = createApp({ corsOrigins: [], ingest: boundary() });
      await request(app).post("/ingest").set("Authorization", token()).set("Content-Type", type)
        .set("Content-Encoding", encoding).send("{}").expect(415);
    },
  );

  it("rejects malformed JSON and gzip and bounds decompressed bytes", async () => {
    const service = boundary();
    const app = createApp({ corsOrigins: [], ingest: service });
    const auth = token();
    await request(app).post("/ingest").set("Authorization", auth).set("Content-Type", "application/json").send("{broken").expect(400);
    await request(app).post("/ingest").set("Authorization", auth).set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip").send("invalid").expect(400);
    const oneMegabyte = Buffer.alloc(1_000_000, "x");
    const compressed = await pipeline(
      Readable.from(Array.from({ length: 300 }, () => oneMegabyte)),
      createGzip({ level: 1 }),
      async (source) => {
        const chunks: Buffer[] = [];
        for await (const chunk of source) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      },
    );
    const bomb = await rawPost(app, compressed, { Authorization: auth, "Content-Encoding": "gzip" });
    expect(bomb.status).toBe(413);
    expect(service.ingest).not.toHaveBeenCalled();
  }, 15_000);

  it("maps safe errors and hides unexpected internals", async () => {
    const service = boundary();
    const app = createApp({ corsOrigins: [], ingest: service });
    vi.mocked(service.authenticate).mockRejectedValueOnce(new IngestError("UNAVAILABLE", undefined, 5));
    const down = await request(app).post("/ingest").set("Authorization", token()).send({});
    expect(down.status).toBe(503);
    expect(down.headers["retry-after"]).toBe("5");
    expect(down.body.code).toBe("UNAVAILABLE");
    vi.mocked(service.ingest).mockRejectedValueOnce(new Error("fake-driver-secret"));
    const error = await request(app).post("/ingest").set("Authorization", token()).send({});
    expect(error.status).toBe(500);
    expect(JSON.stringify(error.body)).not.toContain("fake-driver-secret");
  });

  it("limits concurrent requests and releases the slots after failures", async () => {
    const service = boundary();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(service.ingest).mockImplementation(async () => { await wait; return response; });
    const app = createApp({ corsOrigins: [], ingest: service });
    const auth = token();
    const pending = Array.from({ length: 4 }, () => request(app).post("/ingest").set("Authorization", auth).send({}).then((res) => res.status));
    try {
      await vi.waitFor(() => expect(service.ingest).toHaveBeenCalledTimes(4));
      await request(app).post("/ingest").set("Authorization", auth).send({}).expect(503);
    } finally { release(); }
    expect(await Promise.all(pending)).toEqual([201, 201, 201, 201]);
    vi.mocked(service.ingest).mockRejectedValueOnce(new IngestError("INVALID_REPORT"));
    await request(app).post("/ingest").set("Authorization", auth).send({}).expect(400);
    vi.mocked(service.ingest).mockRejectedValueOnce(new IngestError("UNAVAILABLE", undefined, 5));
    await request(app).post("/ingest").set("Authorization", auth).send({}).expect(503);
    await request(app).post("/ingest").set("Authorization", auth).send({}).expect(201);
  });

  it("keeps processing available while four authenticated clients transmit slowly", async () => {
    const service = boundary();
    const limits = new IngestLimits(5000);
    const app = createApp({ corsOrigins: [], ingest: service, ingestLimits: limits });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const slow = Array.from({ length: 4 }, () => incompleteUpload(server, token()));
    try {
      await vi.waitFor(() => expect(service.authenticate).toHaveBeenCalledTimes(4));
      await request(server).post("/ingest").set("Authorization", token()).send({}).expect(201);
      expect(service.ingest).toHaveBeenCalledTimes(1);
    } finally {
      for (const upload of slow) upload.req.destroy();
      await Promise.all(slow.map((upload) => upload.status));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps processing available during authentication and bounds authentication lookups", async () => {
    const service = boundary();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const authenticated = () => waiting.then(() => repo);
    for (let i = 0; i < 4; i++) vi.mocked(service.authenticate).mockImplementationOnce(authenticated);
    const app = createApp({ corsOrigins: [], ingest: service });
    const send = () => request(app).post("/ingest").set("Authorization", token()).send({}).then((res) => res.status);
    const pending = Array.from({ length: 4 }, send);
    try {
      await vi.waitFor(() => expect(service.authenticate).toHaveBeenCalledTimes(4));
      expect(await send()).toBe(201);
      for (let i = 0; i < 4; i++) vi.mocked(service.authenticate).mockImplementationOnce(authenticated);
      pending.push(...Array.from({ length: 4 }, send));
      await vi.waitFor(() => expect(service.authenticate).toHaveBeenCalledTimes(9));
      expect(await send()).toBe(503);
    } finally { release(); }
    const outcomes = await Promise.all(pending);
    // Eight released authentications may reach the four processing slots in
    // the same turn. Excess processing requests can legitimately retry.
    expect(outcomes.every((status) => status === 201 || status === 503)).toBe(true);
    expect(outcomes.filter((status) => status === 201).length).toBeGreaterThanOrEqual(4);
    expect(await send()).toBe(201);
  });

  it("bounds body readers and releases a slot when a slow client cancels", async () => {
    const service = boundary();
    const limits = new IngestLimits(5000);
    const server = createApp({ corsOrigins: [], ingest: service, ingestLimits: limits }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const uploads = Array.from({ length: 8 }, () => incompleteUpload(server, token()));
    try {
      await vi.waitFor(() => {
        const probe = limits.acquire("body");
        probe?.();
        expect(probe).toBeUndefined();
      });
      await request(server).post("/ingest").set("Authorization", token()).send({}).expect(503);
      uploads[0]!.req.destroy();
      await uploads[0]!.status;
      await vi.waitFor(() => {
        const probe = limits.acquire("body");
        expect(probe).toBeTypeOf("function");
        probe?.();
      });
      await request(server).post("/ingest").set("Authorization", token()).send({}).expect(201);
      expect(service.ingest).toHaveBeenCalledTimes(1);
    } finally {
      for (const upload of uploads) upload.req.destroy();
      await Promise.all(uploads.map((upload) => upload.status));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("returns 408 for an incomplete timed-out body and releases its reader", async () => {
    const service = boundary();
    const limits = new IngestLimits(150);
    const server = createApp({ corsOrigins: [], ingest: service, ingestLimits: limits }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const uploads = Array.from({ length: 8 }, () => incompleteUpload(server, token()));
    try {
      expect(await Promise.all(uploads.map((upload) => upload.status))).toEqual(Array(8).fill(408));
      expect(service.ingest).not.toHaveBeenCalled();
      await request(server).post("/ingest").set("Authorization", token()).send({}).expect(201);
    } finally {
      for (const upload of uploads) upload.req.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  it("caches repeated invalid hashes without blocking a different valid token", async () => {
    const service = boundary();
    vi.mocked(service.authenticate).mockResolvedValueOnce(null);
    const app = createApp({ corsOrigins: [], ingest: service });
    const unknown = token();
    for (let i = 0; i < 300; i++) {
      await request(app).post("/ingest").set("Authorization", unknown).send({}).expect(401);
    }
    expect(service.authenticate).toHaveBeenCalledTimes(1);
    await request(app).post("/ingest").set("Authorization", token()).send({}).expect(201);
    expect(service.authenticate).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("returns 429 for upload 301 while another repository keeps its own window", async () => {
    const service = boundary();
    const app = createApp({ corsOrigins: [], ingest: service });
    const authorization = token();
    for (let i = 0; i < 300; i++) await request(app).post("/ingest").set("Authorization", authorization).send({}).expect(201);
    const limited = await request(app).post("/ingest").set("Authorization", authorization).send({}).expect(429);
    expect(limited.body.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    vi.mocked(service.authenticate).mockResolvedValueOnce({ ...repo, _id: new ObjectId() });
    await request(app).post("/ingest").set("Authorization", token()).send({}).expect(201);
  }, 15_000);
});

describe("ingestion control units", () => {
  it("hashes distinct 256-bit tokens and rejects malformed headers", () => {
    const first = issueToken();
    const second = issueToken();
    expect(first.plaintext).toMatch(/^hsc_[A-Za-z0-9_-]{43}$/);
    expect(first.plaintext).not.toBe(second.plaintext);
    expect(first.record.hash.value()).toHaveLength(32);
    expect(hashAuthorization("Bearer " + first.plaintext)?.value()).toEqual(first.record.hash.value());
    for (const header of [undefined, "Bearer abc", "Basic " + first.plaintext]) expect(hashAuthorization(header)).toBeUndefined();
  });

  it("limits upload attempts per repository and expires negative token entries", () => {
    const limits = new IngestLimits();
    for (let i = 0; i < 300; i++) { limits.checkUpload("a", 0); limits.rememberUnknownToken("hash-" + i, 0); }
    expect(() => limits.checkUpload("a", 1)).toThrow(IngestError);
    expect(limits.isUnknownToken("hash-1", 1)).toBe(true);
    expect(limits.isUnknownToken("valid-hash", 1)).toBe(false);
    expect(() => limits.checkUpload("b", 1)).not.toThrow();
    expect(() => limits.checkUpload("a", 300_000)).not.toThrow();
    expect(limits.isUnknownToken("hash-1", 30_000)).toBe(false);
  });

  it("caches storage usage and refuses the configured threshold (mocked stats)", async () => {
    const client = new MongoClient("mongodb://127.0.0.1:27017");
    const db = client.db("unused");
    const stats = vi.spyOn(db, "command").mockResolvedValue({ dataSize: STORAGE_LIMIT_BYTES, indexSize: 1 });
    const guard = new StorageGuard(db);
    try {
      await expect(guard.check()).rejects.toMatchObject({ code: "STORAGE_LIMIT" });
      await expect(guard.check()).rejects.toMatchObject({ code: "STORAGE_LIMIT" });
      expect(stats).toHaveBeenCalledTimes(1);
    } finally { await client.close(); }
  });

  it("classifies known permanent MongoDB configuration causes without retry guidance", async () => {
    const tls = Object.assign(new Error("synthetic certificate detail"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    for (const error of [new MongoServerError({ code: 18, message: "synthetic auth detail" }),
      new MongoNetworkError("synthetic network detail", { cause: tls })]) {
      await expect(databaseOperation(async () => { throw error; })).rejects.toMatchObject({
        code: "DATABASE_ERROR", status: 500, retryAfter: undefined,
      });
    }
    await expect(databaseOperation(async () => { throw new MongoNetworkError("synthetic disconnect"); }))
      .rejects.toMatchObject({ code: "UNAVAILABLE", status: 503, retryAfter: 5 });
  });

  it.each(["mongodb+srv://example.invalid", "mongodb://example.invalid:27017", "mongodb://localhost,example.invalid", "mongodb://localhost?replicaSet=prod"])(
    "refuses a non-isolated test address", (uri) => expect(() => localTestUri(uri)).toThrow(),
  );

  it("checks public repository ID and visibility through the admin verifier (mocked GitHub)", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const valid = { id: 123, full_name: "octo/shop", private: false, visibility: "public" };
    fetcher.mockResolvedValueOnce(Response.json(valid));
    await expect(verifyPublicRepository("123", "octo/shop", fetcher)).resolves.toEqual({
      repositoryId: "123", owner: "octo", name: "shop", visibility: "public",
    });
    for (const body of [{ ...valid, private: true }, { ...valid, visibility: "private" }, { ...valid, id: 456 }]) {
      fetcher.mockResolvedValueOnce(Response.json(body));
      await expect(verifyPublicRepository("123", "octo/shop", fetcher)).rejects.toThrow();
    }
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(verifyPublicRepository("123", undefined, fetcher)).rejects.toThrow();
  });
});
