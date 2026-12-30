import { hashPassword } from "better-auth/crypto";

import { auth, getConfiguredAdmins } from "./auth.js";
import { getDb } from "./db.js";

/**
 * Ensures the two configured administrator accounts from .env exist with valid
 * credentials and demotes any other accounts that previously held the admin role.
 */
export async function ensureConfiguredAdmins() {
  const admins = getConfiguredAdmins();
  if (admins.length === 0) {
    console.warn("No ADMIN_EMAIL1 / ADMIN_EMAIL2 configured in environment.");
    return;
  }

  const db = getDb();
  const userCollection = db.collection("user");
  const accountCollection = db.collection("account");
  const allowedEmails = admins.map((a) => a.email);

  // Enforce "only two admins": demote any other admin users back to customer
  await userCollection.updateMany(
    { role: "admin", email: { $nin: allowedEmails } },
    { $set: { role: "customer" } }
  );

  for (const admin of admins) {
    let userDoc = await userCollection.findOne({ email: admin.email });

    if (!userDoc) {
      try {
        await auth.api.signUpEmail({
          body: {
            name: admin.name,
            email: admin.email,
            password: admin.password,
          },
        });
      } catch (error) {
        console.warn(`Failed initial signUpEmail for admin ${admin.email}:`, error?.message ?? error);
      }
      userDoc = await userCollection.findOne({ email: admin.email });
    }

    if (!userDoc) continue;

    await userCollection.updateOne(
      { _id: userDoc._id },
      {
        $set: {
          name: admin.name,
          role: "admin",
          emailVerified: true,
          suspended: false,
          managerApplicationStatus: "none",
          updatedAt: new Date(),
        },
      }
    );

    const hashedPassword = await hashPassword(admin.password);
    const userIdStr = String(userDoc._id);
    const existingCredential = await accountCollection.findOne({
      providerId: "credential",
      $or: [{ userId: userDoc._id }, { userId: userIdStr }, { accountId: userIdStr }],
    });

    if (existingCredential) {
      await accountCollection.updateOne(
        { _id: existingCredential._id },
        { $set: { password: hashedPassword, updatedAt: new Date() } }
      );
    } else {
      await accountCollection.insertOne({
        accountId: userIdStr,
        providerId: "credential",
        userId: userDoc._id,
        password: hashedPassword,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  }

  console.log(`Configured ${admins.length} exclusive platform admin(s): ${allowedEmails.join(", ")}`);
}
