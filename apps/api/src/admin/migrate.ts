import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { explicitDatabaseName } from "../config.js";
import { DestructiveOperationError, WRITERS_STOPPED_REQUIRED } from "../db/destructive.js";
import { inspectSchema, migrate, MigrationError } from "../db/migrate.js";
import { errorCode } from "../log.js";

const LOCAL = ["localhost", "127.0.0.1"];

async function main() {
  const { values, positionals } = parseArgs({
    options: { yes: { type: "boolean" }, database: { type: "string" }, "approve-rebuild": { type: "boolean" }, "writers-stopped": { type: "boolean" } }, strict: true, allowPositionals: true,
  });
  const command = positionals[0];
  if (positionals.length !== 1 || (command !== "plan" && command !== "apply") || (command === "plan" && (values["approve-rebuild"] || values["writers-stopped"]))) throw new Error("Invalid admin options.");
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Database is unconfigured.");
  const databaseName = explicitDatabaseName(uri);
  // Reading every row and building an index can both take minutes, and send nothing meanwhile.
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, socketTimeoutMS: 11 * 60_000, waitQueueTimeoutMS: 5000 });
  try {
    const hosts = client.options.srvHost ? [client.options.srvHost] : client.options.hosts.map(host => host.host);
    console.error("Database host: " + hosts.join(", ") + "; database: " + databaseName);
    const remote = !hosts.length || hosts.some(host => !LOCAL.includes(host ?? ""));
    if (remote && !values.yes) {
      console.error("Remote database administration requires --yes.");
      process.exitCode = 1;
      return;
    }
    if (command === "apply" && (remote || values.database !== undefined) && values.database !== databaseName) {
      console.error("Applying a migration to a remote database requires --database with the name shown above. Nothing was changed.");
      process.exitCode = 1;
      return;
    }
    if (command === "apply" && !values["writers-stopped"]) {
      console.error(WRITERS_STOPPED_REQUIRED);
      process.exitCode = 1;
      return;
    }
    await client.connect();
    const db = client.db(databaseName);
    if (command === "plan") {
      console.log(JSON.stringify(await inspectSchema(db), null, 2));
      return;
    }
    const plan = await migrate(db, {
      approveRebuild: values["approve-rebuild"] === true, onStep: step => { console.error("Finished: " + step); },
    });
    console.log(JSON.stringify({ migrated: true, steps: plan.steps }, null, 2));
  } catch (error) {
    if (error instanceof MigrationError || error instanceof DestructiveOperationError) console.error(error.message);
    else console.error("Stopped by " + errorCode(error) + ". Every finished step is kept. Run the same command again to continue.");
    throw error;
  } finally {
    await client.close();
  }
}

void main().catch(() => {
  console.error("Schema migration failed. Check the command, options and database configuration.");
  process.exitCode = 1;
});
