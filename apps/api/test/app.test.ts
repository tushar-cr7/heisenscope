import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { isHealthResponse } from "@heisenscope/shared";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { checkMongoReadiness } from "../src/mongo-readiness.js";

const corsOrigins = ["http://127.0.0.1:5173"];

describe("foundation API", () => {
  it("reports liveness independently of MongoDB", async () => {
    const checkMongo = vi.fn().mockRejectedValue(new Error("Unavailable"));
    const response = await request(createApp({ corsOrigins, checkMongo })).get("/health");
    expect(response.status).toBe(200);
    expect(isHealthResponse(response.body)).toBe(true);
    expect(checkMongo).not.toHaveBeenCalled();
  });

  it("returns 200 readiness only after a successful dependency check", async () => {
    const checkMongo = vi.fn().mockResolvedValue(undefined);
    const response = await request(createApp({ corsOrigins, checkMongo })).get("/ready");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ready", dependencies: { mongodb: "up" } });
    expect(checkMongo).toHaveBeenCalledOnce();
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("returns 503 readiness when the database is unconfigured", async () => {
    const response = await request(createApp({ corsOrigins })).get("/ready");
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "not_ready",
      dependencies: { mongodb: "unconfigured" },
    });
  });

  it("reports database failures safely and recovers on a later check", async () => {
    const checkMongo = vi.fn()
      .mockRejectedValueOnce(new Error("example private connection details"))
      .mockResolvedValueOnce(undefined);
    const app = createApp({ corsOrigins, checkMongo });
    const failure = await request(app).get("/ready");
    expect(failure.status).toBe(503);
    expect(failure.body).toEqual({ status: "not_ready", dependencies: { mongodb: "down" } });
    expect((await request(app).get("/ready")).status).toBe(200);
  });

  it("retries the MongoDB connection after an initial connection failure", async () => {
    const mongo = new MongoClient("mongodb://127.0.0.1:27017/heisenscope");
    const db = mongo.db();
    const connect = vi.spyOn(mongo, "connect")
      .mockRejectedValueOnce(new Error("Temporary connection failure"))
      .mockResolvedValueOnce(mongo);
    vi.spyOn(mongo, "db").mockReturnValue(db);
    const ping = vi.spyOn(db, "command").mockResolvedValue({ ok: 1 });
    const app = createApp({ corsOrigins, checkMongo: () => checkMongoReadiness(mongo) });

    try {
      await request(app).get("/ready").expect(503, {
        status: "not_ready", dependencies: { mongodb: "down" },
      });
      expect(ping).not.toHaveBeenCalled();
      await request(app).get("/ready").expect(200, {
        status: "ready", dependencies: { mongodb: "up" },
      });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(ping).toHaveBeenCalledExactlyOnceWith({ ping: 1, maxTimeMS: 3_000 });
    } finally {
      await mongo.close();
    }
  });

  it("allows configured CORS origins only", async () => {
    const app = createApp({ corsOrigins });
    const allowed = await request(app).get("/health").set("Origin", corsOrigins[0]!);
    expect(allowed.headers["access-control-allow-origin"]).toBe(corsOrigins[0]);
    const denied = await request(app).get("/health").set("Origin", "https://untrusted.example");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("returns JSON for missing routes and invalid request bodies", async () => {
    const app = createApp({ corsOrigins });
    await request(app).get("/missing").expect(404, { error: "Not found" });
    await request(app)
      .post("/missing")
      .set("Content-Type", "application/json")
      .send("{ broken")
      .expect(400, { error: "Invalid JSON" });
    await request(app)
      .post("/missing")
      .send({ data: "x".repeat(110_000) })
      .expect(413, { error: "Request body too large" });
  });

  it.each([
    ["Content-Encoding", "unsupported"],
    ["Content-Type", "application/json; charset=iso-8859-1"],
  ])("preserves 415 for unsupported %s", async (header, value) => {
    await request(createApp({ corsOrigins }))
      .post("/missing")
      .set("Content-Type", "application/json")
      .set(header, value)
      .send('{"test":true}')
      .expect(415, { error: "Unsupported request encoding or charset" });
  });

  it("preserves 400 for a malformed compressed body without leaking parser details", async () => {
    await request(createApp({ corsOrigins }))
      .post("/missing")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .send("not a gzip payload")
      .expect(400, { error: "Invalid request" });
  });
});
