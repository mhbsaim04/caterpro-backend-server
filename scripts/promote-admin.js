import "dotenv/config";

import { ensureConfiguredAdmins } from "../admins.js";
import { connectToMongoDB, disconnectFromMongoDB } from "../db.js";

try {
  await connectToMongoDB();
  await ensureConfiguredAdmins();
} finally {
  await disconnectFromMongoDB();
}
