import assert from "node:assert/strict";
import { test } from "node:test";

import {
  authenticateClerkRequest,
  ClerkAuthError,
  type ClerkAuthDependencies,
} from "../src/auth";
import { normalizeClerkAvatarUrl } from "../src/avatar";
import type { Env } from "../src/env";

const NOW = 1_800_000_000_000;
const ALLOWED_ORIGIN = "https://dm0203mj-alt.github.io";
const ISSUER = "https://example.clerk.accounts.dev";

function makeEnv(): Env {
  return {
    DB: {} as Env["DB"],
    MATCHMAKER: {} as Env["MATCHMAKER"],
    GAME_ROOM: {} as Env["GAME_ROOM"],
    APP_ENVIRONMENT: "test",
    APP_VERSION: "0.1.0",
    ALLOWED_ORIGIN,
    CLERK_ISSUER: ISSUER,
    CLERK_AUDIENCE: "yijing-reversi-online",
    CLERK_INSTANCE_TYPE: "development",
    CLERK_PUBLISHABLE_KEY: "pk_test_example",
    CLERK_SECRET_KEY: "sk_test_example",
    CLERK_JWT_KEY: "test-public-key",
    TICKET_SIGNING_SECRET: "x".repeat(64),
  };
}

function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request("https://worker.example/api/me", {
    headers: {
      Origin: ALLOWED_ORIGIN,
      Authorization: "Bearer header.payload.signature",
      ...headers,
    },
  });
}

interface FakeOverrides {
  isAuthenticated?: boolean;
  stateStatus?: string;
  stateTokenType?: string | null;
  sessionStatus?: string;
  authTokenType?: string;
  userId?: string;
  sessionId?: string;
  claims?: Record<string, unknown>;
  throws?: Error;
}

function makeDependencies(
  overrides: FakeOverrides = {},
  capture?: { client?: unknown; auth?: unknown },
): ClerkAuthDependencies {
  const userId = overrides.userId ?? "user_123";
  const sessionId = overrides.sessionId ?? "sess_123";
  const claims = overrides.claims ?? {
    iss: ISSUER,
    aud: "yijing-reversi-online",
    azp: ALLOWED_ORIGIN,
    sub: userId,
    sid: sessionId,
    exp: Math.floor(NOW / 1000) + 60,
  };

  return {
    now: () => NOW,
    createClient(clientOptions) {
      if (capture) capture.client = clientOptions;
      return {
        async authenticateRequest(_request, authOptions) {
          if (capture) capture.auth = authOptions;
          if (overrides.throws) throw overrides.throws;
          return {
            isAuthenticated: overrides.isAuthenticated ?? true,
            status: overrides.stateStatus ?? "signed-in",
            tokenType: overrides.stateTokenType ?? "session_token",
            toAuth: () => ({
              userId,
              sessionId,
              sessionStatus: overrides.sessionStatus ?? "active",
              tokenType: overrides.authTokenType ?? "session_token",
              sessionClaims: claims,
            }),
          };
        },
      };
    },
  };
}

async function rejectsWithCode(
  promise: Promise<unknown>,
  code: ClerkAuthError["code"],
): Promise<void> {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ClerkAuthError);
    assert.equal(error.code, code);
    return true;
  });
}

test("authenticates an active Clerk session with all required SDK constraints", async () => {
  const capture: { client?: unknown; auth?: unknown } = {};
  const result = await authenticateClerkRequest(
    makeRequest(),
    makeEnv(),
    makeDependencies({}, capture),
  );

  assert.equal(result.userId, "user_123");
  assert.equal(result.sessionId, "sess_123");
  assert.deepEqual(capture.client, {
    secretKey: "sk_test_example",
    publishableKey: "pk_test_example",
    jwtKey: "test-public-key",
  });
  assert.deepEqual(capture.auth, {
    acceptsToken: "session_token",
    authorizedParties: [ALLOWED_ORIGIN],
    audience: "yijing-reversi-online",
    jwtKey: "test-public-key",
  });
});

test("requires the exact frontend Origin and an Authorization bearer token", async () => {
  const env = makeEnv();
  const dependencies = makeDependencies();

  await rejectsWithCode(
    authenticateClerkRequest(
      makeRequest({ Origin: "https://evil.example" }),
      env,
      dependencies,
    ),
    "origin_not_allowed",
  );
  await rejectsWithCode(
    authenticateClerkRequest(
      new Request("https://worker.example/api/me", { headers: { Origin: ALLOWED_ORIGIN } }),
      env,
      dependencies,
    ),
    "bearer_token_required",
  );
});

test("rejects signed-out, pending, and non-session authentication states", async () => {
  const env = makeEnv();

  await rejectsWithCode(
    authenticateClerkRequest(makeRequest(), env, makeDependencies({ isAuthenticated: false })),
    "authentication_failed",
  );
  await rejectsWithCode(
    authenticateClerkRequest(makeRequest(), env, makeDependencies({ sessionStatus: "pending" })),
    "session_not_active",
  );
  await rejectsWithCode(
    authenticateClerkRequest(
      makeRequest(),
      env,
      makeDependencies({ stateTokenType: "oauth_token" }),
    ),
    "authentication_failed",
  );
});

test("independently checks issuer, audience, authorized party, identity, and expiry", async () => {
  const env = makeEnv();
  const baseClaims = {
    iss: ISSUER,
    aud: "yijing-reversi-online",
    azp: ALLOWED_ORIGIN,
    sub: "user_123",
    sid: "sess_123",
    exp: Math.floor(NOW / 1000) + 60,
  };

  const cases: Array<[ClerkAuthError["code"], Record<string, unknown>]> = [
    ["issuer_mismatch", { ...baseClaims, iss: "https://other.clerk.accounts.dev" }],
    ["audience_mismatch", { ...baseClaims, aud: undefined }],
    ["audience_mismatch", { ...baseClaims, aud: "other-audience" }],
    ["authorized_party_mismatch", { ...baseClaims, azp: "https://evil.example" }],
    ["session_claims_invalid", { ...baseClaims, sub: "user_other" }],
    ["session_claims_invalid", { ...baseClaims, sid: "sess_other" }],
    ["session_claims_invalid", { ...baseClaims, exp: Math.floor(NOW / 1000) }],
  ];

  for (const [code, claims] of cases) {
    await rejectsWithCode(
      authenticateClerkRequest(makeRequest(), env, makeDependencies({ claims })),
      code,
    );
  }
});

test("accepts an audience array containing the configured Clerk audience", async () => {
  const result = await authenticateClerkRequest(
    makeRequest(),
    makeEnv(),
    makeDependencies({
      claims: {
        iss: ISSUER,
        aud: ["another-service", "yijing-reversi-online"],
        azp: ALLOWED_ORIGIN,
        sub: "user_123",
        sid: "sess_123",
        exp: Math.floor(NOW / 1000) + 60,
      },
    }),
  );
  assert.equal(result.sessionId, "sess_123");
});

test("only exposes Clerk-managed avatar URLs", () => {
  assert.equal(
    normalizeClerkAvatarUrl("https://img.clerk.com/user/avatar.png#fragment"),
    "https://img.clerk.com/user/avatar.png",
  );
  assert.equal(
    normalizeClerkAvatarUrl("https://images.clerk.dev/user/avatar.webp?width=160"),
    "https://images.clerk.dev/user/avatar.webp?width=160",
  );
  assert.equal(normalizeClerkAvatarUrl("https://tracker.example/pixel.png"), null);
  assert.equal(normalizeClerkAvatarUrl("http://img.clerk.com/insecure.png"), null);
  assert.equal(normalizeClerkAvatarUrl("https://img.clerk.com.evil.test/pixel.png"), null);
});

test("maps Clerk SDK failures to a stable error without leaking details", async () => {
  await assert.rejects(
    authenticateClerkRequest(
      makeRequest(),
      makeEnv(),
      makeDependencies({ throws: new Error("sensitive upstream response") }),
    ),
    (error) => {
      assert.ok(error instanceof ClerkAuthError);
      assert.equal(error.code, "authentication_failed");
      assert.doesNotMatch(error.message, /sensitive/);
      return true;
    },
  );
});
