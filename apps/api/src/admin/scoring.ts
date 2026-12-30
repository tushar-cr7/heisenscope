import { parseArgs } from "node:util";
import { Binary, MongoClient, ObjectId } from "mongodb";
import { z } from "zod";
import { githubIdSchema } from "@heisenscope/shared/ingest";
import { explicitDatabaseName, parseEnv } from "../config.js";
import { collections } from "../db/collections.js";
import { assertLocalAddress, DestructiveOperationError, WRITERS_STOPPED_REQUIRED } from "../db/destructive.js";
import { inspectQueue } from "../queue/inspect.js";
import { OperationError, pauseScoring, resumeScoring } from "../scoring/activity.js";
import { majority } from "../scoring/context.js";
import { FAILURE_PAGE, listFailedSeries, resetSeries, retryFailedSeries } from "../scoring/recovery.js";
import { scoringStatus } from "../scoring/status.js";

const commands = z.enum(["status", "list-failed", "retry", "reset-series", "pause", "resume"]);
const print = (value: unknown) => { console.log(JSON.stringify(value, null, 2)); };

async function main() {
  const { values, positionals } = parseArgs({
    options: { "repository-id": { type: "string" }, "series-id": { type: "string" }, limit: { type: "string" }, after: { type: "string" }, yes: { type: "boolean" },
      recover: { type: "string" }, "writers-stopped": { type: "boolean" } },
    strict: true, allowPositionals: true,
  });
  const command = commands.parse(positionals[0]);
  const id = command === "status" ? undefined : githubIdSchema.parse(values["repository-id"]);
  const series = z.string().regex(/^[a-f0-9]{32}$/).optional().parse(values["series-id"]);
  const limit = z.coerce.number().int().min(1).max(FAILURE_PAGE).optional().parse(values.limit);
  if (command !== "list-failed" && (limit !== undefined || values.after !== undefined)) throw new Error("Invalid admin options.");
  const recover = z.string().regex(/^[a-f0-9]{24}$/).optional().parse(values.recover);
  if (command !== "reset-series" && (recover || values["writers-stopped"])) throw new Error("Invalid admin options.");
  if (positionals.length !== 1 || (series && !["retry", "reset-series"].includes(command)) || (!series && command === "reset-series")) {
    throw new Error("Invalid admin options.");
  }
  const seriesId = series ? new Binary(Buffer.from(series, "hex")) : undefined;

  const { MONGODB_URI: uri, REDIS_URL: redisUrl, SCORING_QUEUE_PREFIX: prefix } = parseEnv(process.env);
  if (!uri) throw new Error("Database is unconfigured.");
  const databaseName = explicitDatabaseName(uri);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, socketTimeoutMS: 60_000, waitQueueTimeoutMS: 5000 });
  try {
    const hosts = client.options.srvHost ? [client.options.srvHost] : client.options.hosts.map(host => host.host);
    console.error("Database host: " + hosts.join(", ") + "; database: " + databaseName);
    if (!values.yes && (!hosts.length || hosts.some(host => host !== "localhost" && host !== "127.0.0.1"))) {
      console.error("Remote database administration requires --yes.");
      process.exitCode = 1;
      return;
    }
    if (command === "reset-series") {
      assertLocalAddress(client);
      if (!values["writers-stopped"]) {
        console.error(WRITERS_STOPPED_REQUIRED);
        process.exitCode = 1;
        return;
      }
    }
    await client.connect();
    const db = client.db(databaseName);
    if (!id) {
      const [work, queue] = await Promise.all([scoringStatus(db), redisUrl ? inspectQueue(redisUrl, prefix) : null]);
      print({ ...work, queue });
      return;
    }
    const repo = await collections(db).repos.findOne({ githubRepoId: id }, { ...majority, projection: { _id: 1 } });
    if (!repo) throw new Error("Repository not found.");
    switch (command) {
      case "list-failed":
        print(await listFailedSeries(db, repo._id, { ...(limit !== undefined && { limit }), ...(values.after !== undefined && { after: values.after }) }));
        return;
      case "retry":
        print({ retried: await retryFailedSeries(db, repo._id, seriesId) });
        return;
      case "reset-series":
        if (seriesId) print(await resetSeries(db, repo._id, seriesId, undefined, recover ? new ObjectId(recover) : undefined));
        return;
      case "pause":
        await pauseScoring(db, repo._id);
        console.error("Scoring is paused. Uploads are still accepted.");
        return;
      case "resume":
        await resumeScoring(db, repo._id);
        console.error((await collections(db).repos.countDocuments({ _id: repo._id, scoringOperation: { $exists: true } }, majority))
          ? "Your pause is removed, but an unfinished purge or reset still keeps scoring off. Repeat it, and it says how to recover it."
          : "Scoring is resumed.");
    }
  } catch (error) {
    if (error instanceof OperationError || error instanceof DestructiveOperationError) console.error(error.message);
    throw error;
  } finally {
    await client.close();
  }
}

void main().catch(() => {
  console.error("Scoring administration failed. Check the command, options and database configuration.");
  process.exitCode = 1;
});
