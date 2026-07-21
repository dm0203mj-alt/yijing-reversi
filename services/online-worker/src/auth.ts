import { createClerkClient } from "@clerk/backend";

import type { Env } from "./env";
import { normalizeClerkAvatarUrl } from "./avatar";
import { isRecord } from "./validation";

export interface AuthenticatedSession {
  userId: string;
  sessionId: string;
  sessionClaims: Readonly<Record<string, unknown>>;
}

export interface ClerkUserSnapshot {
  username: string;
  displayName: string;
  avatarUrl: string | null;
  emailRecoveryEnabled: boolean;
}

export type ClerkAuthErrorCode =
  | "origin_not_allowed"
  | "bearer_token_required"
  | "authentication_failed"
  | "session_not_active"
  | "issuer_mismatch"
  | "audience_mismatch"
  | "authorized_party_mismatch"
  | "session_claims_invalid";

export class ClerkAuthError extends Error {
  constructor(
    readonly code: ClerkAuthErrorCode,
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = "ClerkAuthError";
  }
}

interface ClerkClientOptionsLike {
  secretKey: string;
  publishableKey: string;
  jwtKey: string;
}

interface ClerkAuthenticateOptionsLike {
  acceptsToken: "session_token";
  audience: string;
  authorizedParties: string[];
  jwtKey: string;
}

interface ClerkSessionAuthLike {
  userId?: unknown;
  sessionId?: unknown;
  sessionStatus?: unknown;
  tokenType?: unknown;
  sessionClaims?: unknown;
}

interface ClerkRequestStateLike {
  isAuthenticated: boolean;
  status: string;
  tokenType?: string | null;
  toAuth(): ClerkSessionAuthLike;
}

export interface ClerkAuthenticatorLike {
  authenticateRequest(
    request: Request,
    options: ClerkAuthenticateOptionsLike,
  ): Promise<ClerkRequestStateLike>;
}

export interface ClerkAuthDependencies {
  createClient?: (options: ClerkClientOptionsLike) => ClerkAuthenticatorLike;
  now?: () => number;
}

function defaultCreateClient(options: ClerkClientOptionsLike): ClerkAuthenticatorLike {
  const client = createClerkClient(options);
  return {
    async authenticateRequest(request, authOptions) {
      return client.authenticateRequest(request, authOptions) as unknown as Promise<ClerkRequestStateLike>;
    },
  };
}

function normalizedIssuer(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function hasExpectedAudience(value: unknown, expected: string): boolean {
  return value === expected || (Array.isArray(value) && value.includes(expected));
}

function requireConfiguredValue(value: string, name: string): string {
  if (!value || value.trim() !== value) {
    throw new Error(`${name} is not configured.`);
  }
  return value;
}

function assertProtectedRequestShape(request: Request, env: Env): void {
  if (request.headers.get("Origin") !== env.ALLOWED_ORIGIN) {
    throw new ClerkAuthError("origin_not_allowed", 403, "The request origin is not allowed.");
  }

  const authorization = request.headers.get("Authorization");
  if (!authorization || !/^Bearer [A-Za-z0-9._~-]+$/.test(authorization)) {
    throw new ClerkAuthError(
      "bearer_token_required",
      401,
      "A Clerk session bearer token is required.",
    );
  }
}

export async function authenticateClerkRequest(
  request: Request,
  env: Env,
  dependencies: ClerkAuthDependencies = {},
): Promise<AuthenticatedSession> {
  assertProtectedRequestShape(request, env);

  const createClient = dependencies.createClient ?? defaultCreateClient;
  const now = dependencies.now ?? Date.now;

  try {
    const jwtKey = requireConfiguredValue(env.CLERK_JWT_KEY, "CLERK_JWT_KEY");
    const client = createClient({
      secretKey: requireConfiguredValue(env.CLERK_SECRET_KEY, "CLERK_SECRET_KEY"),
      publishableKey: requireConfiguredValue(
        env.CLERK_PUBLISHABLE_KEY,
        "CLERK_PUBLISHABLE_KEY",
      ),
      jwtKey,
    });
    const state = await client.authenticateRequest(request, {
      acceptsToken: "session_token",
      authorizedParties: [env.ALLOWED_ORIGIN],
      audience: requireConfiguredValue(env.CLERK_AUDIENCE, "CLERK_AUDIENCE"),
      jwtKey,
    });

    if (!state.isAuthenticated || state.status !== "signed-in" || state.tokenType !== "session_token") {
      throw new ClerkAuthError("authentication_failed", 401, "Authentication failed.");
    }

    const auth = state.toAuth();
    if (auth.sessionStatus !== "active" || auth.tokenType !== "session_token") {
      throw new ClerkAuthError("session_not_active", 401, "The Clerk session is not active.");
    }
    if (typeof auth.userId !== "string" || typeof auth.sessionId !== "string") {
      throw new ClerkAuthError("session_claims_invalid", 401, "Session identity is invalid.");
    }
    if (!isRecord(auth.sessionClaims)) {
      throw new ClerkAuthError("session_claims_invalid", 401, "Session claims are invalid.");
    }

    const claims = auth.sessionClaims;
    if (
      typeof claims.iss !== "string" ||
      normalizedIssuer(claims.iss) !== normalizedIssuer(requireConfiguredValue(env.CLERK_ISSUER, "CLERK_ISSUER"))
    ) {
      throw new ClerkAuthError("issuer_mismatch", 401, "Session issuer is invalid.");
    }
    if (!hasExpectedAudience(claims.aud, env.CLERK_AUDIENCE)) {
      throw new ClerkAuthError("audience_mismatch", 401, "Session audience is invalid.");
    }
    if (claims.azp !== env.ALLOWED_ORIGIN) {
      throw new ClerkAuthError(
        "authorized_party_mismatch",
        401,
        "Session authorized party is invalid.",
      );
    }
    if (claims.sub !== auth.userId || claims.sid !== auth.sessionId) {
      throw new ClerkAuthError("session_claims_invalid", 401, "Session identity does not match.");
    }
    if (!Number.isSafeInteger(claims.exp) || (claims.exp as number) <= Math.floor(now() / 1000)) {
      throw new ClerkAuthError("session_claims_invalid", 401, "Session token has expired.");
    }

    return {
      userId: auth.userId,
      sessionId: auth.sessionId,
      sessionClaims: claims,
    };
  } catch (error) {
    if (error instanceof ClerkAuthError) {
      throw error;
    }
    throw new ClerkAuthError("authentication_failed", 401, "Authentication failed.");
  }
}

/** Fetch authoritative account fields only when bootstrapping a local profile. */
export async function getClerkUserSnapshot(
  userId: string,
  env: Env,
): Promise<ClerkUserSnapshot> {
  try {
    const client = createClerkClient({
      secretKey: requireConfiguredValue(env.CLERK_SECRET_KEY, "CLERK_SECRET_KEY"),
      publishableKey: requireConfiguredValue(
        env.CLERK_PUBLISHABLE_KEY,
        "CLERK_PUBLISHABLE_KEY",
      ),
      jwtKey: requireConfiguredValue(env.CLERK_JWT_KEY, "CLERK_JWT_KEY"),
    });
    const user = await client.users.getUser(userId);
    if (user.banned || user.locked) {
      throw new ClerkAuthError("session_not_active", 403, "The Clerk account is not active.");
    }

    const fallback = `player_${userId.replace(/[^A-Za-z0-9_]/g, "").slice(-16) || "account"}`;
    const clerkUsername = user.username?.trim().slice(0, 32);
    const username = clerkUsername && clerkUsername.length >= 2 ? clerkUsername : fallback;
    const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
    return {
      username,
      displayName: fullName || username,
      avatarUrl: normalizeClerkAvatarUrl(user.imageUrl),
      emailRecoveryEnabled: user.emailAddresses.length > 0,
    };
  } catch (error) {
    if (error instanceof ClerkAuthError) throw error;
    throw new ClerkAuthError("authentication_failed", 401, "Unable to load the Clerk account.");
  }
}
