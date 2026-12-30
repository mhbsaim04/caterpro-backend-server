import { fromNodeHeaders } from "better-auth/node";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";
import { ObjectId } from "mongodb";

import { auth } from "./auth.js";
import { getDb } from "./db.js";

const issuer = new URL(process.env.BETTER_AUTH_URL || "http://localhost:3000").origin;
const remoteJWKS = createRemoteJWKSet(new URL(`${issuer}/api/auth/jwks`));

async function verifyBearerJwt(token) {
  const verifyOptions = { issuer, audience: issuer };
  try {
    const { payload } = await jwtVerify(token, remoteJWKS, verifyOptions);
    return payload;
  } catch (error) {
    // Only fall back to reading the same public JWKS from MongoDB if the HTTP
    // JWKS endpoint itself is unreachable (never bypass signature/expiry failures).
    const isJwtFailure =
      error?.code === "ERR_JWT_EXPIRED" ||
      error?.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
      error?.code === "ERR_JWT_CLAIM_VALIDATION_FAILED" ||
      error?.code === "ERR_JWS_INVALID" ||
      error?.code === "ERR_JWT_INVALID" ||
      error?.code === "ERR_JWKS_NO_MATCHING_KEY";
    if (isJwtFailure) throw error;

    const jwkDocs = await getDb().collection("jwks").find().toArray();
    const keys = jwkDocs
      .map((doc) => {
        try {
          const parsed =
            typeof doc.publicKey === "string"
              ? JSON.parse(doc.publicKey)
              : doc.publicKey;
          return parsed ? { ...parsed, kid: String(doc.id ?? doc._id) } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    if (keys.length === 0) throw error;
    const localJWKS = createLocalJWKSet({ keys });
    const { payload } = await jwtVerify(token, localJWKS, verifyOptions);
    return payload;
  }
}

async function resolveUserFromPayload(payload) {
  const userId = typeof payload.id === "string" ? payload.id : payload.sub;
  const email =
    typeof payload.email === "string" ? payload.email.trim().toLowerCase() : null;

  const clauses = [];
  if (userId) {
    clauses.push({ _id: userId });
    if (ObjectId.isValid(userId)) {
      clauses.push({ _id: new ObjectId(userId) });
    }
  }
  if (email) {
    clauses.push({ email });
  }
  if (clauses.length === 0) return null;

  const userDoc = await getDb().collection("user").findOne({ $or: clauses });
  if (!userDoc) return null;

  return {
    id: String(userDoc._id),
    name: userDoc.name,
    email: userDoc.email,
    image: userDoc.image ?? null,
    role: userDoc.role ?? "customer",
    businessName: userDoc.businessName ?? "",
    businessDescription: userDoc.businessDescription ?? "",
    phone: userDoc.phone ?? "",
    address: userDoc.address ?? "",
    suspended: Boolean(userDoc.suspended),
  };
}

export async function requireAuth(request, response, next) {
  const authHeader = request.headers.authorization || "";
  const hasBearer = authHeader.toLowerCase().startsWith("bearer ");

  if (hasBearer) {
    const token = authHeader.slice(7).trim();
    if (!token) {
      response.status(401).json({ error: "Missing Bearer authentication token." });
      return;
    }

    try {
      const payload = await verifyBearerJwt(token);
      const user = await resolveUserFromPayload(payload);
      if (!user) {
        response.status(401).json({ error: "User account no longer exists." });
        return;
      }
      if (user.suspended) {
        response.status(403).json({ error: "This account has been suspended." });
        return;
      }
      request.authSession = { user, jwtPayload: payload, authMethod: "jwt" };
      next();
      return;
    } catch {
      response.status(401).json({ error: "Invalid or expired authentication token." });
      return;
    }
  }

  // Fallback to Better Auth session cookie for same-site browser clients
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(request.headers),
  });

  if (!session) {
    response.status(401).json({ error: "Authentication required." });
    return;
  }

  if (session.user.suspended) {
    response.status(403).json({ error: "This account has been suspended." });
    return;
  }

  request.authSession = { ...session, authMethod: "session" };
  next();
}

export function requireRole(...roles) {
  return (request, response, next) => {
    if (!request.authSession) {
      response.status(401).json({ error: "Authentication required." });
      return;
    }
    if (!roles.includes(request.authSession.user.role)) {
      response.status(403).json({ error: "You do not have permission." });
      return;
    }
    next();
  };
}
