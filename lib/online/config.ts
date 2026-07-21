export interface OnlineRuntimeConfig {
  enabled: boolean;
  apiUrl: string;
  clerkPublishableKey: string;
  configured: boolean;
}

type PublicEnvironment = Record<string, string | undefined>;

function publicEnvironment(): PublicEnvironment {
  const vite = (import.meta as ImportMeta & { env?: PublicEnvironment }).env ?? {};
  const node: PublicEnvironment =
    typeof process === "undefined" ? {} : process.env;
  return {
    VITE_ONLINE_ENABLED:
      vite.VITE_ONLINE_ENABLED ?? node.NEXT_PUBLIC_ONLINE_ENABLED,
    VITE_ONLINE_API_URL:
      vite.VITE_ONLINE_API_URL ?? node.NEXT_PUBLIC_ONLINE_API_URL,
    VITE_CLERK_PUBLISHABLE_KEY:
      vite.VITE_CLERK_PUBLISHABLE_KEY ??
      node.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
  };
}

function normalizeApiUrl(value: string | undefined): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.hostname !== "localhost") return "";
    return url.toString().replace(/\/$/u, "");
  } catch {
    return "";
  }
}

/**
 * The online surface ships dark by default. Production only becomes reachable
 * after the explicit feature flag and both public endpoints are configured.
 */
export function getOnlineRuntimeConfig(): OnlineRuntimeConfig {
  const env = publicEnvironment();
  const apiUrl = normalizeApiUrl(env.VITE_ONLINE_API_URL);
  const clerkPublishableKey = env.VITE_CLERK_PUBLISHABLE_KEY?.trim() ?? "";
  const enabled = env.VITE_ONLINE_ENABLED === "true";
  return {
    enabled,
    apiUrl,
    clerkPublishableKey,
    configured: enabled && Boolean(apiUrl && clerkPublishableKey),
  };
}
