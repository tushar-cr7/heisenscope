import type { MongoClient } from "mongodb";

export async function checkMongoReadiness(mongo: MongoClient): Promise<void> {
  // Retry an initial failed connection before attempting another ping.
  await mongo.connect();
  await mongo.db().command({ ping: 1, maxTimeMS: 3_000 });
}
