import { readFile } from "node:fs/promises";

import { MongoClient } from "mongodb";

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be configured to connect to MongoDB`);
  }
  return value;
}

let client;
let database;

async function seedCollection(db, collectionName, fileName) {
  const collection = db.collection(collectionName);
  if ((await collection.countDocuments()) > 0) return;
  const raw = await readFile(new URL(`./seed/${fileName}`, import.meta.url), "utf8");
  const records = JSON.parse(raw);
  if (records.length > 0) {
    await collection.insertMany(records);
    console.log(`Seeded ${records.length} ${collectionName} records into MongoDB.`);
  }
}

export async function connectToMongoDB() {
  if (database) return database;

  client = new MongoClient(requiredEnv("MONGODB_URI"), { maxPoolSize: 10 });
  await client.connect();
  database = client.db(process.env.MONGODB_DB_NAME || "caterproDB");

  await database.collection("bookings").createIndex({ customerEmail: 1 });
  await database.collection("bookings").createIndex({ catererEmail: 1 });
  await database.collection("bookings").createIndex({ status: 1 });

  await seedCollection(database, "packages", "packages.json");
  await seedCollection(database, "categories", "categories.json");
  await seedCollection(database, "partners", "partners.json");

  console.log("You successfully connected to MongoDB!");
  return database;
}

export function getDb() {
  if (!database) {
    throw new Error("MongoDB is not connected. Call connectToMongoDB() first.");
  }
  return database;
}

// Call this only when your application terminates
export async function disconnectFromMongoDB() {
  await client?.close();
  client = undefined;
  database = undefined;
}
