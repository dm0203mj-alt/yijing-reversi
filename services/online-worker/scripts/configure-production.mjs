import { readFileSync, writeFileSync } from "node:fs";
import { createPublicKey } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXPECTED_AUDIENCE = "yijing-reversi-online";
const EXPECTED_ORIGIN = "https://dm0203mj-alt.github.io";
const EXPECTED_WORKER_NAME = "yijing-reversi-online";
const CLERK_INSTANCE_TYPES = new Set(["production", "development"]);
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PLACEHOLDER_MARKERS = [
  "replace-me",
  "replace_me",
  "placeholder",
  "change-me",
  "changeme",
  "your-domain",
  "yourdomain",
  "example.com",
  "example.org",
  "example.net",
];

const REQUIRED_NAMES = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "D1_DATABASE_ID",
  "CLERK_ISSUER",
  "CLERK_AUDIENCE",
  "CLERK_PUBLISHABLE_KEY",
  "TICKET_SIGNING_SECRET",
  "CLERK_SECRET_KEY",
  "CLERK_JWT_KEY",
  "ONLINE_WORKER_URL",
];

function value(environment, name) {
  return environment[name]?.trim() ?? "";
}

function clerkInstanceType(environment) {
  return value(environment, "CLERK_INSTANCE_TYPE") || "production";
}

function containsPlaceholder(candidate) {
  const normalized = candidate.toLowerCase();
  return PLACEHOLDER_MARKERS.some((marker) => normalized.includes(marker));
}

function isHttpsOrigin(candidate) {
  if (!candidate || containsPlaceholder(candidate)) return false;
  try {
    const url = new URL(candidate);
    return (
      url.protocol === "https:" &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.pathname === "" || url.pathname === "/")
    );
  } catch {
    return false;
  }
}

function normalizedPem(candidate) {
  return candidate.replaceAll("\\n", "\n").trim();
}

function isPublicKeyPem(candidate) {
  const pem = normalizedPem(candidate);
  if (
    !pem.startsWith("-----BEGIN PUBLIC KEY-----\n") ||
    !pem.endsWith("\n-----END PUBLIC KEY-----") ||
    containsPlaceholder(pem)
  ) {
    return false;
  }
  try {
    const key = createPublicKey(pem);
    return key.type === "public" && key.asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
}

/** @param {Record<string, string | undefined>} [environment] */
export function validateProductionEnvironment(environment = process.env) {
  const errors = [];

  for (const name of REQUIRED_NAMES) {
    if (!value(environment, name)) {
      errors.push(`${name} is required.`);
    }
  }

  const cloudflareToken = value(environment, "CLOUDFLARE_API_TOKEN");
  if (
    cloudflareToken &&
    (Buffer.byteLength(cloudflareToken, "utf8") < 20 ||
      /\s/u.test(cloudflareToken) ||
      containsPlaceholder(cloudflareToken))
  ) {
    errors.push("CLOUDFLARE_API_TOKEN is not a valid non-placeholder API token.");
  }

  const accountId = value(environment, "CLOUDFLARE_ACCOUNT_ID");
  if (accountId && !/^[a-f0-9]{32}$/iu.test(accountId)) {
    errors.push("CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account ID.");
  }

  const databaseId = value(environment, "D1_DATABASE_ID");
  if (
    databaseId &&
    (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(databaseId) ||
      databaseId === "00000000-0000-0000-0000-000000000000")
  ) {
    errors.push("D1_DATABASE_ID must be a non-placeholder UUID.");
  }

  const issuer = value(environment, "CLERK_ISSUER");
  if (issuer && !isHttpsOrigin(issuer)) {
    errors.push("CLERK_ISSUER must be a non-placeholder HTTPS origin.");
  }

  const audience = value(environment, "CLERK_AUDIENCE");
  if (audience && audience !== EXPECTED_AUDIENCE) {
    errors.push(`CLERK_AUDIENCE must be exactly '${EXPECTED_AUDIENCE}'.`);
  }

  const instanceType = clerkInstanceType(environment);
  if (!CLERK_INSTANCE_TYPES.has(instanceType)) {
    errors.push("CLERK_INSTANCE_TYPE must be exactly 'production' or 'development'.");
  }
  const clerkKeyEnvironment = instanceType === "development" ? "test" : "live";

  const publishableKey = value(environment, "CLERK_PUBLISHABLE_KEY");
  if (
    publishableKey &&
    (!new RegExp(`^pk_${clerkKeyEnvironment}_[A-Za-z0-9_-]{16,}={0,2}$`, "u").test(publishableKey) ||
      containsPlaceholder(publishableKey))
  ) {
    errors.push(
      `CLERK_PUBLISHABLE_KEY must be a non-placeholder ${instanceType === "development" ? "development" : "production"} publishable key.`,
    );
  }

  const clerkSecret = value(environment, "CLERK_SECRET_KEY");
  if (
    clerkSecret &&
    (!new RegExp(`^sk_${clerkKeyEnvironment}_[A-Za-z0-9_-]{16,}$`, "u").test(clerkSecret) ||
      containsPlaceholder(clerkSecret))
  ) {
    errors.push(
      `CLERK_SECRET_KEY must be a non-placeholder ${instanceType === "development" ? "development" : "production"} secret key.`,
    );
  }

  const jwtKey = value(environment, "CLERK_JWT_KEY");
  if (jwtKey && !isPublicKeyPem(jwtKey)) {
    errors.push("CLERK_JWT_KEY must be a non-placeholder PEM public key.");
  }

  const ticketSecret = value(environment, "TICKET_SIGNING_SECRET");
  if (
    ticketSecret &&
    (Buffer.byteLength(ticketSecret, "utf8") < 32 || containsPlaceholder(ticketSecret))
  ) {
    errors.push("TICKET_SIGNING_SECRET must contain at least 32 UTF-8 bytes.");
  }

  const workerUrl = value(environment, "ONLINE_WORKER_URL");
  if (workerUrl && !isHttpsOrigin(workerUrl)) {
    errors.push("ONLINE_WORKER_URL must be a non-placeholder HTTPS origin.");
  }

  return { valid: errors.length === 0, errors };
}

function productionSecrets(environment) {
  return {
    TICKET_SIGNING_SECRET: value(environment, "TICKET_SIGNING_SECRET"),
    CLERK_SECRET_KEY: value(environment, "CLERK_SECRET_KEY"),
    CLERK_JWT_KEY: normalizedPem(value(environment, "CLERK_JWT_KEY")),
  };
}

function readConfig(configUrl) {
  try {
    return JSON.parse(readFileSync(configUrl, "utf8"));
  } catch {
    throw new Error("wrangler.jsonc could not be read as JSON.");
  }
}

function assertProductionBindings(config) {
  const production = config.env?.production;
  const database = production?.d1_databases?.[0];
  if (!production?.vars || !database) {
    throw new Error("wrangler.jsonc is missing the production environment bindings.");
  }
  if (production.name !== EXPECTED_WORKER_NAME) {
    throw new Error("wrangler.jsonc has an unexpected production Worker name.");
  }
  if (production.vars.ALLOWED_ORIGIN !== EXPECTED_ORIGIN) {
    throw new Error("wrangler.jsonc has an unexpected production allowed Origin.");
  }
  if (database.binding !== "DB" || database.database_name !== EXPECTED_WORKER_NAME) {
    throw new Error("wrangler.jsonc has an unexpected production D1 binding.");
  }
  return { production, database };
}

/**
 * @param {{
 *   environment?: Record<string, string | undefined>;
 *   configUrl?: URL;
 *   secretsFile?: string;
 * }} [options]
 */
export function configureProduction({
  environment = process.env,
  configUrl = new URL("../wrangler.jsonc", import.meta.url),
  secretsFile,
} = {}) {
  const validation = validateProductionEnvironment(environment);
  if (!validation.valid) {
    throw new Error(`Production configuration validation failed:\n- ${validation.errors.join("\n- ")}`);
  }
  const relativeToRepository = secretsFile
    ? relative(REPOSITORY_ROOT, secretsFile)
    : "";
  const insideRepository =
    relativeToRepository === "" ||
    (!isAbsolute(relativeToRepository) &&
      relativeToRepository !== ".." &&
      !relativeToRepository.startsWith(`..${sep}`));
  if (!secretsFile || !isAbsolute(secretsFile) || insideRepository) {
    throw new Error("--secrets-file must be an absolute path outside the repository.");
  }

  const config = readConfig(configUrl);
  const { production, database } = assertProductionBindings(config);
  production.vars.CLERK_ISSUER = value(environment, "CLERK_ISSUER");
  production.vars.CLERK_AUDIENCE = value(environment, "CLERK_AUDIENCE");
  production.vars.CLERK_INSTANCE_TYPE = clerkInstanceType(environment);
  production.vars.CLERK_PUBLISHABLE_KEY = value(environment, "CLERK_PUBLISHABLE_KEY");
  database.database_id = value(environment, "D1_DATABASE_ID");

  // The file lives in the runner's private temp directory, is never printed,
  // and is consumed by one atomic `wrangler deploy --secrets-file` call.
  writeFileSync(secretsFile, `${JSON.stringify(productionSecrets(environment))}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  writeFileSync(configUrl, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function secretsFileArgument(argv) {
  const index = argv.indexOf("--secrets-file");
  const candidate = index >= 0 ? argv[index + 1] : undefined;
  if (!candidate || argv.length !== 2) {
    throw new Error("Usage: configure-production.mjs --secrets-file <absolute-path>");
  }
  return candidate;
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  try {
    configureProduction({ secretsFile: secretsFileArgument(process.argv.slice(2)) });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Production configuration failed.");
    process.exitCode = 1;
  }
}
