import { readFileSync, writeFileSync } from "node:fs";

const required = [
  "D1_DATABASE_ID",
  "CLERK_ISSUER",
  "CLERK_AUDIENCE",
  "CLERK_PUBLISHABLE_KEY",
];

for (const name of required) {
  if (!process.env[name]?.trim()) {
    throw new Error(`Missing required production variable: ${name}`);
  }
}

const configUrl = new URL("../wrangler.jsonc", import.meta.url);
const config = JSON.parse(readFileSync(configUrl, "utf8"));
const production = config.env?.production;
if (!production?.vars || !production.d1_databases?.[0]) {
  throw new Error("wrangler.jsonc is missing the production environment bindings");
}

production.vars.CLERK_ISSUER = process.env.CLERK_ISSUER;
production.vars.CLERK_AUDIENCE = process.env.CLERK_AUDIENCE;
production.vars.CLERK_PUBLISHABLE_KEY = process.env.CLERK_PUBLISHABLE_KEY;
production.d1_databases[0].database_id = process.env.D1_DATABASE_ID;

if (
  production.vars.CLERK_ISSUER.includes("replace-me") ||
  production.vars.CLERK_PUBLISHABLE_KEY.includes("replace_me") ||
  production.d1_databases[0].database_id.startsWith("00000000-")
) {
  throw new Error("Production bindings still contain placeholder values");
}

writeFileSync(configUrl, `${JSON.stringify(config, null, 2)}\n`, "utf8");
