import assert from "node:assert/strict";
import test from "node:test";

import {
  OnlineApiClient,
  OnlineApiError,
} from "../lib/online/api-client";

test("realtime tickets use an injected Clerk token only in the Authorization header", async () => {
  let tokenCalls = 0;
  let receivedUrl = "";
  let receivedInit: RequestInit | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    receivedUrl = input.toString();
    receivedInit = init;
    return Response.json({
      v: 1,
      data: {
        ticket: "short-lived-ticket",
        expiresAt: 45_000,
        expiresIn: 45,
        purpose: "game",
        target: "game:match_0001",
      },
    });
  };
  const client = new OnlineApiClient({
    baseUrl: "https://online.example",
    getToken: async () => {
      tokenCalls += 1;
      return "clerk-session-jwt";
    },
    fetch: fetchImpl,
  });

  const result = await client.getRealtimeTicket({ purpose: "game", matchId: "match_0001" });

  assert.equal(tokenCalls, 1);
  assert.equal(receivedUrl, "https://online.example/api/realtime-ticket");
  assert.equal(new Headers(receivedInit?.headers).get("Authorization"), "Bearer clerk-session-jwt");
  assert.equal(receivedUrl.includes("clerk-session-jwt"), false);
  assert.deepEqual(JSON.parse(receivedInit?.body as string), {
    purpose: "game",
    matchId: "match_0001",
  });
  assert.equal(result.ticket, "short-lived-ticket");
});

test("normalizes API error envelopes into OnlineApiError", async () => {
  const client = new OnlineApiClient({
    baseUrl: "https://online.example",
    getToken: async () => "token",
    fetch: async () =>
      Response.json(
        {
          error: {
            code: "origin_not_allowed",
            message: "Origin rejected.",
            requestId: "request_0001",
            details: { allow: false },
          },
        },
        { status: 403 },
      ),
  });

  await assert.rejects(
    () => client.get<{ ok: boolean }>("api/me"),
    (error: unknown) => {
      assert.ok(error instanceof OnlineApiError);
      assert.equal(error.code, "origin_not_allowed");
      assert.equal(error.status, 403);
      assert.equal(error.requestId, "request_0001");
      return true;
    },
  );
});

test("does not issue a request when no Clerk session token is available", async () => {
  let fetched = false;
  const client = new OnlineApiClient({
    baseUrl: "https://online.example",
    getToken: async () => null,
    fetch: async () => {
      fetched = true;
      return Response.json({ v: 1, data: {} });
    },
  });

  await assert.rejects(
    () => client.get("api/me"),
    (error: unknown) => error instanceof OnlineApiError && error.code === "not_authenticated",
  );
  assert.equal(fetched, false);
});
