import { MongoClient } from "mongodb";
import { randomUUID } from "node:crypto";

// Keep test configuration completely separate from the application's URI.
// Disallow discovery, SRV, multi-hosts, credentials, and query options.
export function localTestUri(uri: string): string {
  if (!/^mongodb:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?(?:\/[A-Za-z0-9_-]*)?$/.test(uri)) {
    throw new Error("MONGODB_TEST_URI must identify one standalone loopback MongoDB server.");
  }
  return uri;
}

export function makeTestClient(uri: string): MongoClient {
  return new MongoClient(localTestUri(uri), { directConnection: true, serverSelectionTimeoutMS: 2000, socketTimeoutMS: 10_000, waitQueueTimeoutMS: 2000 });
}

export function uniqueTestDatabase(client: MongoClient) {
  return client.db("hs203_test_" + randomUUID().replaceAll("-", ""));
}
