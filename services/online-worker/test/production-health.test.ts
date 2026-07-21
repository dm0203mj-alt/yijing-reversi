import assert from "node:assert/strict";
import test from "node:test";

import {
  checkProductionHealth,
  validateProductionHealth,
} from "../scripts/check-production-health.mjs";

const validBody = {
  ok: true,
  service: "yijing-reversi-online",
  version: "0.1.0",
  environment: "production",
  d1: { status: "ok" },
};

test("production health requires the exact service, environment, version and D1 status", () => {
  assert.deepEqual(validateProductionHealth(validBody), []);
  const errors = validateProductionHealth({
    ...validBody,
    ok: false,
    service: "other-service",
    version: "",
    environment: "development",
    d1: { status: "unavailable" },
  });
  assert.equal(errors.length, 5);
});

test("production health checks the exact GitHub Pages CORS origin", async () => {
  let requestedOrigin = "";
  const result = await checkProductionHealth({
    environment: {
      NODE_ENV: "test",
      ONLINE_WORKER_URL: "https://yijing-reversi-online.dm0203mj.workers.dev",
    },
    attempts: 1,
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      requestedOrigin = new Headers(init?.headers).get("Origin") ?? "";
      return Response.json(validBody, {
        headers: {
          "access-control-allow-origin": "https://dm0203mj-alt.github.io",
        },
      });
    },
  });

  assert.equal(requestedOrigin, "https://dm0203mj-alt.github.io");
  assert.deepEqual(result, validBody);
});

test("production health failures never echo response bodies", async () => {
  const sensitiveValue = "must-not-appear-in-errors";
  await assert.rejects(
    checkProductionHealth({
      environment: {
        NODE_ENV: "test",
        ONLINE_WORKER_URL: "https://yijing-reversi-online.dm0203mj.workers.dev",
      },
      attempts: 1,
      fetchImpl: async () =>
        Response.json(
          { ...validBody, ok: false, internal: sensitiveValue },
          {
            headers: {
              "access-control-allow-origin": "https://dm0203mj-alt.github.io",
            },
          },
        ),
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /ok=true/u);
      assert.doesNotMatch(error.message, new RegExp(sensitiveValue, "u"));
      return true;
    },
  );
});
