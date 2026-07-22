import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  configureProduction,
  validateProductionEnvironment,
} from "../scripts/configure-production.mjs";

const validJwtPublicKey = generateKeyPairSync("rsa", { modulusLength: 1024 })
  .publicKey.export({ format: "pem", type: "spki" })
  .toString()
  .trim();

function validEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    CLOUDFLARE_API_TOKEN: "cloudflare_token_abcdefghijklmnopqrstuvwxyz",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    D1_DATABASE_ID: "12345678-1234-4234-9234-123456789abc",
    CLERK_ISSUER: "https://lasting-lion.clerk.accounts.dev",
    CLERK_AUDIENCE: "yijing-reversi-online",
    CLERK_INSTANCE_TYPE: "production",
    CLERK_PUBLISHABLE_KEY: `pk_live_${"p".repeat(32)}`,
    TICKET_SIGNING_SECRET: "t".repeat(32),
    CLERK_SECRET_KEY: `sk_live_${"s".repeat(32)}`,
    CLERK_JWT_KEY: validJwtPublicKey.replaceAll("\n", "\\n"),
    ONLINE_WORKER_URL: "https://yijing-reversi-online.dm0203mj.workers.dev",
  };
}

test("production validation accepts the complete production contract", () => {
  assert.deepEqual(validateProductionEnvironment(validEnvironment()), {
    valid: true,
    errors: [],
  });
});

test("production validation defaults to strict live Clerk keys", () => {
  const environment = validEnvironment();
  delete environment.CLERK_INSTANCE_TYPE;
  assert.deepEqual(validateProductionEnvironment(environment), {
    valid: true,
    errors: [],
  });

  environment.CLERK_PUBLISHABLE_KEY = `pk_test_${"p".repeat(32)}`;
  environment.CLERK_SECRET_KEY = `sk_test_${"s".repeat(32)}`;
  const result = validateProductionEnvironment(environment);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /production publishable key/u);
  assert.match(result.errors.join("\n"), /production secret key/u);
});

test("production deployment can explicitly use a non-placeholder Clerk development instance", () => {
  const environment = {
    ...validEnvironment(),
    CLERK_INSTANCE_TYPE: "development",
    CLERK_PUBLISHABLE_KEY: `pk_test_${"p".repeat(32)}`,
    CLERK_SECRET_KEY: `sk_test_${"s".repeat(32)}`,
  };

  assert.deepEqual(validateProductionEnvironment(environment), {
    valid: true,
    errors: [],
  });

  environment.CLERK_PUBLISHABLE_KEY = `pk_live_${"p".repeat(32)}`;
  environment.CLERK_SECRET_KEY = `sk_live_${"s".repeat(32)}`;
  const mismatched = validateProductionEnvironment(environment);
  assert.equal(mismatched.valid, false);
  assert.match(mismatched.errors.join("\n"), /development publishable key/u);
  assert.match(mismatched.errors.join("\n"), /development secret key/u);
});

test("production validation rejects unknown Clerk instance modes", () => {
  const result = validateProductionEnvironment({
    ...validEnvironment(),
    CLERK_INSTANCE_TYPE: "preview",
  });
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /CLERK_INSTANCE_TYPE/u);
});

test("production validation rejects every unsafe binding without echoing values", () => {
  const environment = {
    ...validEnvironment(),
    CLOUDFLARE_API_TOKEN: "replace-me-token",
    CLOUDFLARE_ACCOUNT_ID: "not-an-account",
    D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000",
    CLERK_ISSUER: "http://private.invalid/path?secret=yes",
    CLERK_AUDIENCE: "wrong-audience",
    CLERK_INSTANCE_TYPE: "preview",
    CLERK_PUBLISHABLE_KEY: "pk_test_not-production",
    TICKET_SIGNING_SECRET: "too-short",
    CLERK_SECRET_KEY: "sk_test_not-production",
    CLERK_JWT_KEY: "secret-jwt-value",
    ONLINE_WORKER_URL: "http://private.invalid/worker?secret=yes",
  };
  const result = validateProductionEnvironment(environment);
  const combined = result.errors.join("\n");
  const productionEntries = Object.entries(environment).filter(([name]) => name !== "NODE_ENV");

  assert.equal(result.valid, false);
  for (const [name] of productionEntries) assert.match(combined, new RegExp(name, "u"));
  for (const [, configuredValue] of productionEntries) {
    if (!configuredValue) continue;
    assert.doesNotMatch(combined, new RegExp(configuredValue.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  }
});

test("invalid production input does not mutate config or create a secret file", () => {
  const directory = mkdtempSync(join(tmpdir(), "yijing-production-invalid-"));
  try {
    const configPath = join(directory, "wrangler.jsonc");
    const secretsPath = join(directory, "worker-secrets.json");
    const original = '{"env":{"production":{}}}\n';
    writeFileSync(configPath, original, "utf8");

    assert.throws(
      () =>
        configureProduction({
          environment: { ...validEnvironment(), TICKET_SIGNING_SECRET: "short" },
          configUrl: new URL(`file:///${configPath.replaceAll("\\", "/")}`),
          secretsFile: secretsPath,
        }),
      /TICKET_SIGNING_SECRET/u,
    );
    assert.equal(readFileSync(configPath, "utf8"), original);
    assert.equal(existsSync(secretsPath), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("configuration writes public bindings and a separate atomic secrets file", () => {
  const directory = mkdtempSync(join(tmpdir(), "yijing-production-valid-"));
  try {
    const sourceConfig = new URL("../wrangler.jsonc", import.meta.url);
    const configPath = join(directory, "wrangler.jsonc");
    const secretsPath = join(directory, "worker-secrets.json");
    writeFileSync(configPath, readFileSync(sourceConfig, "utf8"), "utf8");
    const environment = validEnvironment();

    configureProduction({
      environment,
      configUrl: new URL(`file:///${configPath.replaceAll("\\", "/")}`),
      secretsFile: secretsPath,
    });

    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(config.env.production.vars.CLERK_ISSUER, environment.CLERK_ISSUER);
    assert.equal(config.env.production.vars.CLERK_AUDIENCE, environment.CLERK_AUDIENCE);
    assert.equal(
      config.env.production.vars.CLERK_INSTANCE_TYPE,
      environment.CLERK_INSTANCE_TYPE,
    );
    assert.equal(
      config.env.production.vars.CLERK_PUBLISHABLE_KEY,
      environment.CLERK_PUBLISHABLE_KEY,
    );
    assert.equal(config.env.production.d1_databases[0].database_id, environment.D1_DATABASE_ID);

    const secrets = JSON.parse(readFileSync(secretsPath, "utf8"));
    assert.equal(secrets.TICKET_SIGNING_SECRET, environment.TICKET_SIGNING_SECRET);
    assert.equal(secrets.CLERK_SECRET_KEY, environment.CLERK_SECRET_KEY);
    assert.match(secrets.CLERK_JWT_KEY, /BEGIN PUBLIC KEY-----\n/u);
    assert.equal("CLOUDFLARE_API_TOKEN" in secrets, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
