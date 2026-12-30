// The scoring worker with its real modules and an in-memory queue in place of Redis. Built code only.
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { MongoClient } from "mongodb";
import { WorkerActivity } from "../dist/scoring/activity.js";
import { ScoringProcessor } from "../dist/scoring/processor.js";
import { Reconciler } from "../dist/scoring/reconcile.js";
import "../dist/worker-runtime.js"; // Loads BullMQ and ioredis, which a real worker holds in memory too.

const uri = process.env.MONGODB_URI;
const client = await new MongoClient(uri, { maxPoolSize: 5, socketTimeoutMS: 60_000 }).connect(); // As in src/worker.ts.
const db = client.db();
const jobs = new Map();
const dispatcher = { prepare: async () => {}, dispatch: async job => { jobs.set(JSON.stringify(job), job); } };
const options = { db, dispatcher, log: () => {} };
const processor = new ScoringProcessor({ ...options, activity: new WorkerActivity(db) }), reconciler = new Reconciler(options);
const pending = () => db.collection("runs").countDocuments({ scoringPendingAt: { $type: "date" } });

async function drain() {
  const times = [], passes = [];
  while (await pending()) {
    let started = performance.now();
    await reconciler.tick();
    passes.push(performance.now() - started);
    if (!jobs.size) throw new Error("Pending work was not dispatched");
    for (const [id, job] of jobs) {
      started = performance.now();
      await processor.process(job);
      times.push(performance.now() - started);
      jobs.delete(id);
    }
  }
  return { times, passes };
}
process.on("message", message => {
  if (message === "drain") void drain().then(drained => process.send({ drained }), error => process.send({ failed: String(error?.stack) }));
});
const beat = setInterval(() => { void new WorkerActivity(db).heartbeat().catch(() => {}); }, 10_000);
process.on("disconnect", () => { clearInterval(beat); process.exit(0); });
process.send({ up: true });
