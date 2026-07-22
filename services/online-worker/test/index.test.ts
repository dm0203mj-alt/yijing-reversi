import assert from "node:assert/strict";
import test from "node:test";

import type { Env } from "../src/env";
import { fetchHandler } from "../src/index";

function envHarness() {
  const calls = { matchmakerIds: 0, gameIds: 0 };
  const statement = {
    bind() { return this; },
    async first<T>() { return { ok: 1 } as T; },
    async all<T>() { return { success: true, results: [] as T[] }; },
    async run<T>() { return { success: true, results: [] as T[] }; },
  };
  const namespace = (key: "matchmakerIds" | "gameIds") => ({
    idFromName(name: string) {
      calls[key] += 1;
      return { toString: () => name };
    },
    newUniqueId() { return { toString: () => "unique" }; },
    get() { return { fetch: async () => new Response(null, { status: 101 }) }; },
  });
  const env: Env = {
    DB: {
      prepare: () => statement,
      batch: async () => [],
    },
    MATCHMAKER: namespace("matchmakerIds"),
    GAME_ROOM: namespace("gameIds"),
    APP_ENVIRONMENT: "test",
    APP_VERSION: "test",
    ALLOWED_ORIGIN: "https://dm0203mj-alt.github.io",
    CLERK_ISSUER: "https://example.clerk.accounts.dev",
    CLERK_AUDIENCE: "yijing-reversi-online",
    CLERK_INSTANCE_TYPE: "development",
    CLERK_PUBLISHABLE_KEY: "pk_test_example",
    CLERK_SECRET_KEY: "sk_test_example",
    CLERK_JWT_KEY: "test-key",
    TICKET_SIGNING_SECRET: "12345678901234567890123456789012",
  };
  return { env, calls };
}

test("health reports D1 without leaking configuration", async () => {
  const { env } = envHarness();
  const response = await fetchHandler(new Request("https://api.example/health"), env);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.ok, true);
  const serialized = JSON.stringify(body);
  assert.doesNotMatch(serialized, /secret|clerk.*key/i);
});

test("protected API rejects a missing bearer before accessing data", async () => {
  const { env } = envHarness();
  const response = await fetchHandler(
    new Request("https://api.example/api/me", {
      headers: { Origin: env.ALLOWED_ORIGIN },
    }),
    env,
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "bearer_token_required");
});

test("invalid realtime tickets are rejected before obtaining a Durable Object stub", async () => {
  const { env, calls } = envHarness();
  const response = await fetchHandler(
    new Request(
      "https://api.example/realtime?purpose=game&matchId=match_0001&ticket=invalid",
      {
        headers: {
          Origin: env.ALLOWED_ORIGIN,
          Upgrade: "websocket",
        },
      },
    ),
    env,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(calls, { matchmakerIds: 0, gameIds: 0 });
});

test("the diagnostic WebSocket echo route does not exist outside development", async () => {
  const { env } = envHarness();
  env.APP_ENVIRONMENT = "production";
  const response = await fetchHandler(
    new Request("https://api.example/ws-echo", {
      headers: { Upgrade: "websocket" },
    }),
    env,
  );

  assert.equal(response.status, 404);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "not_found");
});
