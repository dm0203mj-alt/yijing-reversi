import assert from "node:assert/strict";
import test from "node:test";

import {
  runOnlineEnvironmentValidation,
  validateOnlineEnvironment,
} from "../scripts/validate-online-env.mjs";

const validOnlineEnvironment = {
  VITE_ONLINE_ENABLED: "true",
  VITE_ONLINE_API_URL: "https://yijing-reversi-online.workers.dev",
  VITE_CLERK_PUBLISHABLE_KEY:
    "pk_live_bGFzdGluZy1saW9uLmNsZXJrLmFjY291bnRzLmRldiQ",
};

test("online validation passes when the feature is disabled", () => {
  assert.deepEqual(
    validateOnlineEnvironment({
      VITE_ONLINE_ENABLED: "false",
      VITE_ONLINE_API_URL: "not-a-url",
      VITE_CLERK_PUBLISHABLE_KEY: "replace-me",
    }),
    { enabled: false, valid: true, errors: [] },
  );
});

test("online validation passes with a valid HTTPS API and Clerk key", () => {
  assert.deepEqual(validateOnlineEnvironment(validOnlineEnvironment), {
    enabled: true,
    valid: true,
    errors: [],
  });
});

test("online validation rejects a feature flag that runtime would not enable", () => {
  const result = validateOnlineEnvironment({
    ...validOnlineEnvironment,
    VITE_ONLINE_ENABLED: "TRUE",
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /VITE_ONLINE_ENABLED/u);
});

test("online validation rejects missing production values", () => {
  const result = validateOnlineEnvironment({ VITE_ONLINE_ENABLED: "true" });

  assert.equal(result.valid, false);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /VITE_ONLINE_API_URL/u);
  assert.match(result.errors[1], /VITE_CLERK_PUBLISHABLE_KEY/u);
});

test("online validation rejects HTTP and placeholder values", () => {
  const insecure = validateOnlineEnvironment({
    ...validOnlineEnvironment,
    VITE_ONLINE_API_URL: "http://api.example.com",
  });
  const placeholder = validateOnlineEnvironment({
    ...validOnlineEnvironment,
    VITE_ONLINE_API_URL: "https://replace-me.workers.dev",
    VITE_CLERK_PUBLISHABLE_KEY: "pk_live_replace_me_123456789",
  });

  assert.equal(insecure.valid, false);
  assert.match(insecure.errors.join("\n"), /HTTPS origin/u);
  assert.equal(placeholder.valid, false);
  assert.equal(placeholder.errors.length, 2);
});

test("online validation requires the Worker root origin", () => {
  for (const value of [
    "https://worker.example.test/api",
    "https://user:password@worker.example.test",
    "https://worker.example.test?token=public",
  ]) {
    const result = validateOnlineEnvironment({
      ...validOnlineEnvironment,
      VITE_ONLINE_API_URL: value,
    });
    assert.equal(result.valid, false);
    assert.match(result.errors.join("\n"), /HTTPS origin/u);
  }
});

test("online validation rejects malformed Clerk publishable keys", () => {
  const result = validateOnlineEnvironment({
    ...validOnlineEnvironment,
    VITE_CLERK_PUBLISHABLE_KEY: "sk_live_this-is-not-public",
  });

  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /Clerk publishable key/u);
});

test("validation errors never echo configured values", () => {
  const privateApiValue = "http://sensitive-api.internal/private";
  const privateKeyValue = "secret-value-that-must-not-appear";
  const output = [];
  const exitCode = runOnlineEnvironmentValidation(
    {
      VITE_ONLINE_ENABLED: "true",
      VITE_ONLINE_API_URL: privateApiValue,
      VITE_CLERK_PUBLISHABLE_KEY: privateKeyValue,
    },
    (message) => output.push(message),
  );
  const combinedOutput = output.join("\n");

  assert.equal(exitCode, 1);
  assert.doesNotMatch(combinedOutput, new RegExp(privateApiValue, "u"));
  assert.doesNotMatch(combinedOutput, new RegExp(privateKeyValue, "u"));
  assert.match(combinedOutput, /VITE_ONLINE_API_URL/u);
  assert.match(combinedOutput, /VITE_CLERK_PUBLISHABLE_KEY/u);
});
