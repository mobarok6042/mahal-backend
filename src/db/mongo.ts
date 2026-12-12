import { MongoClient, type Db } from "mongodb";

export type MongoConnection = {
  client: MongoClient;
  db: Db;
};

/** Opens one MongoDB client for the whole process. Call close() on shutdown. */
export async function connectMongo(uri: string, dbName: string): Promise<MongoConnection> {
  const client = new MongoClient(uri, {
    appName: "mahal-backend",
    serverSelectionTimeoutMS: 10_000,
  });
  await client.connect();
  await client.db("admin").command({ ping: 1 });
  return { client, db: client.db(dbName) };
}

/** Indexes that keep the auth collections fast and enforce uniqueness. */
export async function ensureAuthIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection("user").createIndex({ email: 1 }, { unique: true }),
    db.collection("session").createIndex({ token: 1 }, { unique: true }),
    db.collection("session").createIndex({ userId: 1 }),
    // Expired sessions are removed automatically by MongoDB.
    db.collection("session").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("account").createIndex({ providerId: 1, accountId: 1 }, { unique: true }),
    db.collection("account").createIndex({ userId: 1 }),
    db.collection("verification").createIndex({ identifier: 1 }),
    db.collection("verification").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
}
