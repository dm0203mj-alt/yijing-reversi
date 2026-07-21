const CLERK_AVATAR_HOSTS = new Set(["img.clerk.com", "images.clerk.dev"]);

/**
 * Only Clerk-managed image hosts may be exposed to another player's browser.
 * This prevents profiles from becoming arbitrary third-party tracking pixels.
 */
export function normalizeClerkAvatarUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !CLERK_AVATAR_HOSTS.has(url.hostname)) return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}
