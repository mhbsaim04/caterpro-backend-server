import { fromNodeHeaders } from "better-auth/node";

import { auth } from "./auth.js";

export async function requireAuth(request, response, next) {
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

  request.authSession = session;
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
