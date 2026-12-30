import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { MongoClient } from "mongodb";

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be configured to use authentication`);
  }
  return value;
}

export function getConfiguredAdmins() {
  return [
    {
      name: process.env.ADMIN_NAME1?.trim(),
      email: process.env.ADMIN_EMAIL1?.trim().toLowerCase(),
      password: process.env.ADMIN_PASSWORD1,
    },
    {
      name: process.env.ADMIN_NAME2?.trim(),
      email: process.env.ADMIN_EMAIL2?.trim().toLowerCase(),
      password: process.env.ADMIN_PASSWORD2,
    },
  ].filter((admin) => admin.name && admin.email && admin.password);
}

export function isConfiguredAdminEmail(email) {
  if (!email) return false;
  const normalized = String(email).trim().toLowerCase();
  return getConfiguredAdmins().some((admin) => admin.email === normalized);
}

const mongoClient = new MongoClient(requiredEnv("MONGODB_URI"), {
  maxPoolSize: 10,
});
const googleClientId = process.env.GOOGLE_CLIENT_ID;
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
const trustedOrigin = new URL(requiredEnv("BETTER_AUTH_URL")).origin;

export const auth = betterAuth({
  appName: "CaterPro",
  baseURL: requiredEnv("BETTER_AUTH_URL"),
  secret: requiredEnv("BETTER_AUTH_SECRET"),
  database: mongodbAdapter(
    mongoClient.db(process.env.MONGODB_DB_NAME || "caterproDB")
  ),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
  },
  plugins: [
    jwt({
      jwt: {
        issuer: trustedOrigin,
        audience: trustedOrigin,
        expirationTime: "1h",
        definePayload: ({ user }) => ({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role ?? "customer",
          businessName: user.businessName ?? undefined,
          suspended: Boolean(user.suspended),
        }),
      },
    }),
  ],
  ...(googleClientId && googleClientSecret
    ? {
        socialProviders: {
          google: {
            clientId: googleClientId,
            clientSecret: googleClientSecret,
          },
        },
      }
    : {}),
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const email = String(user.email || "").trim().toLowerCase();
          const isAdmin = isConfiguredAdminEmail(email);
          return {
            data: {
              ...user,
              role: isAdmin ? "admin" : "customer",
              ...(isAdmin ? { emailVerified: true } : {}),
            },
          };
        },
      },
    },
  },
  user: {
    additionalFields: {
      role: {
        type: "string",
        required: false,
        defaultValue: "customer",
        input: false,
      },
      businessName: {
        type: "string",
        required: false,
        input: true,
      },
      managerApplicationStatus: {
        type: "string",
        required: false,
        defaultValue: "none",
        input: false,
      },
      suspended: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      phone: {
        type: "string",
        required: false,
        input: true,
      },
      address: {
        type: "string",
        required: false,
        input: true,
      },
      businessDescription: {
        type: "string",
        required: false,
        input: true,
      },
    },
  },
});
