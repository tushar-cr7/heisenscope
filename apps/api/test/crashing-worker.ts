import { Collection, type AnyBulkWriteOperation } from "mongodb";
import { collections, type ScoreDocument } from "../src/db/collections.js";
import { WorkerActivity } from "../src/scoring/activity.js";
import type { ScoringJob } from "../src/scoring/jobs.js";
import { ScoringProcessor } from "../src/scoring/processor.js";
import { makeTestClient } from "./test-db.js";

// A worker process that dies on the first scores it writes for one repository, as if that
// repository's evidence exhausted its memory. Jobs run in order until then.
const [uri, database, poison, jobs] = process.argv.slice(2) as [string, string, string, string];
const client = await makeTestClient(uri).connect();
const db = client.db(database);
const write = Collection.prototype.bulkWrite;
Collection.prototype.bulkWrite = function (this: Collection, operations: AnyBulkWriteOperation[], ...rest) {
  for (const operation of operations) {
    if (this.collectionName === collections(db).scores.collectionName && "replaceOne" in operation &&
      (operation.replaceOne.replacement as ScoreDocument).repoId.toHexString() === poison) process.exit(73);
  }
  return write.call(this, operations, ...rest);
};
const nowhere = { prepare: () => Promise.resolve(), dispatch: () => Promise.reject(new Error("no queue")) };
const processor = new ScoringProcessor({ db, activity: new WorkerActivity(db), dispatcher: nowhere, log: () => {} });
for (const job of JSON.parse(jobs) as ScoringJob[]) await processor.process(job);
await client.close();
