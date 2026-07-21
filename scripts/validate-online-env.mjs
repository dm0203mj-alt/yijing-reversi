import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const PLACEHOLDER_MARKERS = [
  "replace-me",
  "replace_me",
  "replace.me",
  "placeholder",
  "change-me",
  "changeme",
  "yourdomain",
  "your-domain",
  "example.com",
  "example.org",
  "example.net",
];

function containsPlaceholder(value) {
  const normalized = value.toLowerCase();
  return (
    PLACEHOLDER_MARKERS.some((marker) => normalized.includes(marker)) ||
    /<[^>]+>/u.test(value)
  );
}

function isValidApiUrl(value) {
  if (containsPlaceholder(value)) return false;

  try {
    const url = new URL(value);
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

function isValidClerkPublishableKey(value) {
  return (
    !containsPlaceholder(value) &&
    /^pk_(?:test|live)_[A-Za-z0-9_-]{16,}$/u.test(value)
  );
}

/**
 * Validate only public build-time configuration. The returned errors never
 * contain environment values so CI output cannot disclose configured keys.
 */
export function validateOnlineEnvironment(environment = process.env) {
  const rawEnabled = environment.VITE_ONLINE_ENABLED ?? "";

  if (rawEnabled === "" || rawEnabled === "false") {
    return { enabled: false, valid: true, errors: [] };
  }

  if (rawEnabled !== "true") {
    return {
      enabled: false,
      valid: false,
      errors: ["VITE_ONLINE_ENABLED must be exactly 'true' or 'false'."],
    };
  }

  const errors = [];
  const apiUrl = environment.VITE_ONLINE_API_URL?.trim() ?? "";
  const clerkPublishableKey =
    environment.VITE_CLERK_PUBLISHABLE_KEY?.trim() ?? "";

  if (!apiUrl) {
    errors.push("VITE_ONLINE_API_URL is required when online mode is enabled.");
  } else if (!isValidApiUrl(apiUrl)) {
    errors.push("VITE_ONLINE_API_URL must be a non-placeholder HTTPS origin.");
  }

  if (!clerkPublishableKey) {
    errors.push(
      "VITE_CLERK_PUBLISHABLE_KEY is required when online mode is enabled.",
    );
  } else if (!isValidClerkPublishableKey(clerkPublishableKey)) {
    errors.push(
      "VITE_CLERK_PUBLISHABLE_KEY must be a non-placeholder Clerk publishable key.",
    );
  }

  return {
    enabled: true,
    valid: errors.length === 0,
    errors,
  };
}

export function runOnlineEnvironmentValidation(
  environment = process.env,
  writeError = (message) => console.error(message),
) {
  const result = validateOnlineEnvironment(environment);

  if (!result.valid) {
    writeError("Online configuration validation failed:");
    for (const error of result.errors) writeError(`- ${error}`);
    return 1;
  }

  return 0;
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  process.exitCode = runOnlineEnvironmentValidation();
}
