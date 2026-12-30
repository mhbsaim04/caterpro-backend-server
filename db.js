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

export async function connectToMongoDB() {
  if (database) return database;

  client = new MongoClient(requiredEnv("MONGODB_URI"), { maxPoolSize: 10 });
  await client.connect();
  database = client.db(process.env.MONGODB_DB_NAME || "caterproDB");

  await database.collection("bookings").createIndex({ customerEmail: 1 });
  await database.collection("bookings").createIndex({ catererEmail: 1 });
  await database.collection("bookings").createIndex({ status: 1 });
  await database.collection("notifications").createIndex({ recipientEmail: 1, createdAt: -1 });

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
