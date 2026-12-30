import { parseArgs } from "node:util";
import { MongoClient, ObjectId } from "mongodb";
import { z } from "zod";
import { githubIdSchema, repositorySchema } from "@heisenscope/shared/ingest";
import { operatorNameSchema } from "@heisenscope/shared/quarantine";
import { collections, STORAGE_LIMIT_BYTES } from "../db/collections.js";
import { assertLocalAddress, DestructiveOperationError, WRITERS_STOPPED_REQUIRED } from "../db/destructive.js";
import { createIndexInitializer } from "../db/indexes.js";
import { Repos } from "../db/repos.js";
import { verifyPublicRepository } from "./github.js";
import { explicitDatabaseName } from "../config.js";
import { providerNames } from "../diagnosis/providers.js";
import { OperationError } from "../scoring/activity.js";
import { inspectRepositoryStorage, purgeRepositoryStorage, PartialPurgeError } from "../db/storage.js";

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      repository: { type: "string" }, "repository-id": { type: "string" }, "token-id": { type: "string" },
      "retention-days": { type: "string" }, yes: { type: "boolean" },
      "quota-bytes": { type: "string" }, "dry-run": { type: "boolean" },
      execute: { type: "boolean" }, "confirm-repository-id": { type: "string" },
      recover: { type: "string" }, "writers-stopped": { type: "boolean" },
      operator: { type: "string" }, provider: { type: "string", multiple: true },
    },
    strict: true, allowPositionals: true,
  });
  const command = positionals[0];
  const id = githubIdSchema.safeParse(values["repository-id"]);
  if (positionals.length !== 1 || !id.success || !["create", "add-token", "revoke-token", "add-read-token", "revoke-read-token",
    "add-manage-token", "revoke-manage-token", "allow-disclosure", "revoke-disclosure", "inspect-storage", "purge-storage", "set-quota"].includes(command ?? "")) {
    throw new Error("Invalid admin command.");
  }
  if (command === "purge-storage" && values.execute &&
    (values["dry-run"] || !values.yes || values["confirm-repository-id"] !== id.data)) {
    console.error("Destructive purge requires --execute --yes --confirm-repository-id matching --repository-id. Uploads and scoring stop until it completes.");
    process.exitCode = 1;
    return;
  }
  const list = command?.endsWith("-read-token") ? "readTokens" : command?.endsWith("-manage-token") ? "manageTokens" : "uploadTokens";
  const revoking = command?.startsWith("revoke-") === true && command.endsWith("token"), adding = command?.startsWith("add-") === true;
  const named = command === "add-manage-token" || command === "allow-disclosure", providers = [...new Set(values.provider ?? [])];
  if (command === "allow-disclosure" && !values.yes) {
    console.error("This allows excerpts of failure messages to leave this system for " + providers.filter(name => providerNames.some(known => known === name)).join(", ") +
      " whenever an operator asks for an analysis. Redaction lowers the risk and does not remove it. Repeat with --yes.");
    process.exitCode = 1;
    return;
  }
  const quota = values["quota-bytes"] === undefined ? undefined : Number(values["quota-bytes"]);
  if ((values["retention-days"] !== undefined && (command !== "create" || values["retention-days"] !== "90")) ||
    (command === "create" && !repositorySchema.safeParse(values.repository).success) ||
    (command !== "create" && values.repository !== undefined) ||
    (named ? !operatorNameSchema.safeParse(values.operator).success : values.operator !== undefined) ||
    (command === "allow-disclosure" ? !providers.length || providers.some(name => !providerNames.some(known => known === name)) : providers.length > 0) ||
    (revoking && !z.uuid().safeParse(values["token-id"]).success) ||
    (!revoking && values["token-id"] !== undefined) ||
    (quota !== undefined && (!/^[1-9][0-9]*$/.test(values["quota-bytes"]!) || !Number.isSafeInteger(quota) ||
      quota > STORAGE_LIMIT_BYTES || !["create", "set-quota"].includes(command ?? ""))) ||
    (command === "set-quota" && quota === undefined) ||
    (command !== "purge-storage" && (values["dry-run"] || values.execute || values["confirm-repository-id"] !== undefined)) ||
    (!values.execute && (values["confirm-repository-id"] !== undefined || values.recover !== undefined || values["writers-stopped"])) ||
    (values.recover !== undefined && !/^[a-f0-9]{24}$/.test(values.recover))) {
    throw new Error("Invalid admin options.");
  }
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Database is unconfigured.");
  const databaseName = explicitDatabaseName(uri);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, socketTimeoutMS: 10_000, waitQueueTimeoutMS: 5000 });
  try {
    const hosts = client.options.srvHost ? [client.options.srvHost] : client.options.hosts.map((host) => host.host);
    console.error("Database host: " + hosts.join(", ") + "; database: " + databaseName);
    if (!hosts.length || hosts.some((host) => host !== "localhost" && host !== "127.0.0.1")) {
      if (!values.yes) {
        console.error("Remote database administration requires --yes.");
        process.exitCode = 1;
        return;
      }
    }
    if (command === "purge-storage" && values.execute) {
      try {
        assertLocalAddress(client);
      } catch (error) {
        if (error instanceof DestructiveOperationError) console.error(error.message);
        throw error;
      }
      if (!values["writers-stopped"]) {
        console.error(WRITERS_STOPPED_REQUIRED);
        process.exitCode = 1;
        return;
      }
    }
    const repository = command === "create" || adding
      ? await verifyPublicRepository(id.data, command === "create" ? values.repository : undefined)
      : undefined;
    await client.connect();
    const db = client.db(databaseName);
    if (command === "inspect-storage") {
      console.log(JSON.stringify(await inspectRepositoryStorage(db, id.data), null, 2));
      return;
    }
    if (command === "purge-storage") {
      try {
        console.log(JSON.stringify(await purgeRepositoryStorage(db, id.data, {
          execute: values.execute === true, yes: values.yes === true,
          ...(values["confirm-repository-id"] !== undefined && { confirmation: values["confirm-repository-id"] }),
          ...(values.recover !== undefined && { recover: new ObjectId(values.recover) }),
        }), null, 2));
      } catch (error) {
        if (error instanceof PartialPurgeError) console.error("Incomplete purge after deleting " +
          error.deletedRuns + " runs and " + error.deletedScores + " scores. Uploads and scoring stay off until it is completed. Repeat the command, and it says how to recover it.");
        if (error instanceof OperationError || error instanceof DestructiveOperationError) console.error(error.message);
        throw error;
      }
      return;
    }
    await createIndexInitializer(db)();
    if (command === "set-quota") {
      const result = await collections(db).repos.updateOne({ githubRepoId: id.data },
        { $set: { storageQuotaBytes: quota! } }, { writeConcern: { w: "majority" } });
      if (result.matchedCount !== 1) throw new Error("Repository not found.");
      console.log(JSON.stringify({ repositoryId: id.data, storageQuotaBytes: quota }));
      return;
    }
    const repos = new Repos(collections(db).repos);
    if (revoking) {
      if (!await repos.revoke(id.data, values["token-id"]!, list)) throw new Error("No active token matched.");
      console.error("Token revoked.");
      return;
    }
    if (command === "allow-disclosure" || command === "revoke-disclosure") {
      if (!await repos.setDisclosure(id.data, command === "allow-disclosure" ? { providers, operator: values.operator! } : null)) throw new Error("Repository not found.");
      console.error(command === "allow-disclosure" ? "Disclosure allowed." : "Disclosure revoked. What was already sent cannot be recalled.");
      return;
    }
    if (!repository) throw new Error("Public repository verification failed.");
    const result = command === "create" ? await repos.create(repository, quota) :
      await repos.addToken(repository, list, values.operator);
    if (!result) throw new Error("Repository missing or token capacity reached.");
    console.error("Token ID: " + result.tokenId);
    // This is the one authorized disclosure, directly to the administrator's stdout.
    process.stdout.write(result.token + "\n");
  } finally {
    await client.close();
  }
}

void main().catch(() => {
  console.error("Repository administration failed. Check the command, public repository and database configuration.");
  process.exitCode = 1;
});
