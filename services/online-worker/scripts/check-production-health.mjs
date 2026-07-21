import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const EXPECTED_ORIGIN = "https://dm0203mj-alt.github.io";
const EXPECTED_SERVICE = "yijing-reversi-online";

class HealthCheckError extends Error {}

function safeHttpsOrigin(candidate) {
  try {
    const url = new URL(candidate);
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "" && url.pathname !== "/")
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function validateProductionHealth(body) {
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return ["Health response must be a JSON object."];
  }
  if (body.ok !== true) errors.push("Health response did not report ok=true.");
  if (body.service !== EXPECTED_SERVICE) errors.push("Health response service name is incorrect.");
  if (body.environment !== "production") errors.push("Health response environment is not production.");
  if (body.d1?.status !== "ok") errors.push("Health response did not report D1 as ready.");
  if (typeof body.version !== "string" || !body.version.trim()) {
    errors.push("Health response is missing a service version.");
  }
  return errors;
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

export async function checkProductionHealth({
  environment = process.env,
  fetchImpl = fetch,
  attempts = 5,
  timeoutMs = 15_000,
  wait = delay,
} = {}) {
  const workerUrl = safeHttpsOrigin(environment.ONLINE_WORKER_URL?.trim() ?? "");
  if (!workerUrl) {
    throw new Error("ONLINE_WORKER_URL must be a valid HTTPS origin.");
  }

  const healthUrl = new URL("/health", workerUrl);
  let lastReason = "Health endpoint was unavailable.";

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(healthUrl, {
        headers: { Accept: "application/json", Origin: EXPECTED_ORIGIN },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new HealthCheckError(`Health endpoint returned HTTP ${response.status}.`);
      }
      if (response.headers.get("access-control-allow-origin") !== EXPECTED_ORIGIN) {
        throw new HealthCheckError("Health endpoint CORS Origin is missing or incorrect.");
      }

      let body;
      try {
        body = await response.json();
      } catch {
        throw new HealthCheckError("Health endpoint did not return valid JSON.");
      }
      const errors = validateProductionHealth(body);
      if (errors.length > 0) throw new HealthCheckError(errors.join(" "));
      return body;
    } catch (error) {
      lastReason =
        error instanceof HealthCheckError ? error.message : "Health endpoint request failed.";
    } finally {
      clearTimeout(timeout);
    }

    if (attempt < attempts) await wait(attempt * 1_000);
  }

  throw new Error(`Production health check failed after ${attempts} attempts. ${lastReason}`);
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  checkProductionHealth()
    .then((body) => {
      console.log(`Production health check passed for version ${body.version}.`);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : "Production health check failed.");
      process.exitCode = 1;
    });
}
