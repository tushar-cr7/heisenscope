import { Collection, MongoClient, ObjectId } from "mongodb";
import { purgeRepositoryStorage } from "../src/db/storage.js";
import { IngestService } from "../src/ingest/service.js";
import { uploadBody } from "./scoring-fixture.js";

// A purge or an upload in a process of its own that stops moving just before one of its writes, as
// if it were suspended there. The test then lets it go on with a message, or kills it.
const [uri, database, repoId, kind] = process.argv.slice(2) as [string, string, string, "purge" | "upload"];
const [collection, method] = kind === "purge" ? ["tests", "deleteMany"] as const : ["runs", "insertOne"] as const;

const original = Collection.prototype[method] as (...args: unknown[]) => Promise<unknown>;
(Collection.prototype as unknown as Record<string, unknown>)[method] = async function (this: Collection, ...args: unknown[]) {
  if (this.collectionName === collection) {
    const resumed = new Promise(resolve => { process.once("message", resolve); });
    process.send!("held");
    await resumed;
  }
  return original.apply(this, args);
};

const client = await new MongoClient(uri, { directConnection: true }).connect(), db = client.db(database);
const work = kind === "purge" ? purgeRepositoryStorage(db, "123", { execute: true, yes: true, confirmation: "123" })
  : new IngestService(db).ingest({ _id: new ObjectId(repoId), githubRepoId: "123", retentionDays: 90 }, uploadBody({ runId: "900" }));
const result = await work.then(() => "done", (error: { code?: string }) => error.code ?? String(error));
await client.close();
process.send!(result, () => { process.disconnect(); });
