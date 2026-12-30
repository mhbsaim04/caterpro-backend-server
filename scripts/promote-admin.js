import "dotenv/config";

import { MongoClient } from "mongodb";

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !email.includes("@")) {
  throw new Error("Usage: npm run admin:promote -- admin@example.com");
}

const uri = process.env.MONGODB_URI;
if (!uri) {
  throw new Error("MONGODB_URI must be configured.");
}

const client = new MongoClient(uri);

try {
  await client.connect();
  const result = await client
    .db(process.env.MONGODB_DB_NAME || "caterproDB")
    .collection("user")
    .updateOne({ email }, { $set: { role: "admin" } });

  if (result.matchedCount === 0) {
    throw new Error("No account found. Register the account before promotion.");
  }
  console.log(
    result.modifiedCount === 1
      ? "Administrator role assigned."
      : "This account already has the administrator role."
  );
} finally {
  await client.close();
}
