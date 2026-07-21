export type OnlineRuntimeStatus = "disabled" | "misconfigured" | "ready";

export interface OnlineRuntimeConfig {
  enabled: boolean;
  apiUrl: string;
  clerkPublishableKey: string;
  configured: boolean;
  status: OnlineRuntimeStatus;
  /** A user-safe explanation which never contains environment values or secrets. */
  reason: string | null;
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
    const localHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (
      (url.protocol !== "https:" && !localHttp) ||
      !url.hostname ||
      Boolean(url.username || url.password || url.search || url.hash) ||
      (url.pathname !== "" && url.pathname !== "/")
    ) {
      return "";
    }
    return url.toString().replace(/\/$/u, "");
  } catch {
    return "";
  }
}

function isPlaceholder(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/[_\s]+/gu, "-");
  return /<[^>]+>/u.test(value) || [
    "replace-me",
    "replace.me",
    "placeholder",
    "change-me",
    "changeme",
    "your-worker",
    "your-clerk",
    "your-domain",
    "yourdomain",
    "example.com",
    "example.org",
    "example.net",
  ].some((marker) => normalized.includes(marker));
}

function isClerkPublishableKey(value: string): boolean {
  return /^pk_(?:test|live)_[A-Za-z0-9_-]{16,}={0,2}$/u.test(value);
}

/**
 * The online surface ships dark by default. Production only becomes reachable
 * after the explicit feature flag and both public endpoints are configured.
 */
export function getOnlineRuntimeConfig(environment?: PublicEnvironment): OnlineRuntimeConfig {
  const env = environment ?? publicEnvironment();
  const apiUrl = normalizeApiUrl(env.VITE_ONLINE_API_URL);
  const clerkPublishableKey = env.VITE_CLERK_PUBLISHABLE_KEY?.trim() ?? "";
  const enabled = env.VITE_ONLINE_ENABLED === "true";
  const apiConfigured = Boolean(apiUrl) && !isPlaceholder(apiUrl);
  const clerkConfigured =
    isClerkPublishableKey(clerkPublishableKey) && !isPlaceholder(clerkPublishableKey);

  let status: OnlineRuntimeStatus;
  let reason: string | null;
  if (!enabled) {
    status = "disabled";
    reason = "在线账号功能正在灰度准备中，当前可继续体验单机棋局。";
  } else if (!apiConfigured && !clerkConfigured) {
    status = "misconfigured";
    reason = "在线账号服务尚未完成配置，当前可继续体验单机棋局。";
  } else if (!apiConfigured) {
    status = "misconfigured";
    reason = "在线账号服务地址暂不可用，当前可继续体验单机棋局。";
  } else if (!clerkConfigured) {
    status = "misconfigured";
    reason = "登录服务尚未完成配置，当前可继续体验单机棋局。";
  } else {
    status = "ready";
    reason = null;
  }

  return {
    enabled,
    apiUrl,
    clerkPublishableKey,
    configured: status === "ready",
    status,
    reason,
  };
}
