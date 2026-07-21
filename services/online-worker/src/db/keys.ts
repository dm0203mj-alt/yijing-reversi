const KEY_MAX_LENGTH = 255;

/** Canonical form for case-insensitive lookups and retry/idempotency keys. */
export function normalizeLookupKey(value: string): string {
  const normalized = value.normalize("NFKC").trim().toLocaleLowerCase("en-US");
  if (!normalized || normalized.length > KEY_MAX_LENGTH) {
    throw new RangeError("Lookup key must contain between 1 and 255 characters");
  }
  return normalized;
}

/** Both friendship tables store one lexicographically sorted row per user pair. */
export function makeUserPair(firstUserId: string, secondUserId: string) {
  const first = firstUserId.trim();
  const second = secondUserId.trim();
  if (!first || !second || first === second) {
    throw new TypeError("A user pair requires two distinct non-empty IDs");
  }

  const [userLowId, userHighId] = first < second ? [first, second] : [second, first];
  return { userLowId, userHighId } as const;
}

export type ReportTargetType = "user" | "match" | "chat_message";

export function makeReportTargetKey(type: ReportTargetType, targetId: string): string {
  return `${type}:${normalizeLookupKey(targetId)}`;
}
