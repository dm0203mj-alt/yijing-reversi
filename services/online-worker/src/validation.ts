export const REALTIME_TICKET_TTL_SECONDS = 45;

export type RealtimePurpose = "lobby" | "queue" | "game";
export type RealtimeTarget = "matchmaker:global" | `game-room:${string}`;

export interface RealtimeTicketRequest {
  purpose: RealtimePurpose;
  matchId?: string;
}

export interface RealtimeTicketClaims {
  v: 1;
  userId: string;
  sessionId: string;
  purpose: RealtimePurpose;
  target: RealtimeTarget;
  matchId?: string;
  nonce: string;
  iat: number;
  exp: number;
}

const ENTITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,254}$/;
const MATCH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,95}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class InputValidationError extends Error {
  readonly code = "invalid_input";

  constructor(
    message: string,
    readonly path = "$",
  ) {
    super(message);
    this.name = "InputValidationError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireRecord(value: unknown, path = "$ ".trim()): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new InputValidationError("Expected an object.", path);
  }
  return value;
}

export function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
  path = "$",
): void {
  const allowed = new Set([...required, ...optional]);

  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new InputValidationError("Required field is missing.", `${path}.${key}`);
    }
  }

  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new InputValidationError("Unexpected field.", `${path}.${key}`);
    }
  }
}

interface StringRules {
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  trimmed?: boolean;
}

export function requireString(
  value: Record<string, unknown>,
  key: string,
  rules: StringRules = {},
  path = "$",
): string {
  const candidate = value[key];

  if (typeof candidate !== "string") {
    throw new InputValidationError("Expected a string.", `${path}.${key}`);
  }
  if (rules.trimmed && candidate !== candidate.trim()) {
    throw new InputValidationError("String must not contain surrounding whitespace.", `${path}.${key}`);
  }
  if (rules.minLength !== undefined && candidate.length < rules.minLength) {
    throw new InputValidationError("String is too short.", `${path}.${key}`);
  }
  if (rules.maxLength !== undefined && candidate.length > rules.maxLength) {
    throw new InputValidationError("String is too long.", `${path}.${key}`);
  }
  if (rules.pattern && !rules.pattern.test(candidate)) {
    throw new InputValidationError("String has an invalid format.", `${path}.${key}`);
  }

  return candidate;
}

export function optionalString(
  value: Record<string, unknown>,
  key: string,
  rules: StringRules = {},
  path = "$",
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(value, key)) {
    return undefined;
  }
  return requireString(value, key, rules, path);
}

export function requireInteger(
  value: Record<string, unknown>,
  key: string,
  minimum = Number.MIN_SAFE_INTEGER,
  maximum = Number.MAX_SAFE_INTEGER,
  path = "$",
): number {
  const candidate = value[key];

  if (!Number.isSafeInteger(candidate) || (candidate as number) < minimum || (candidate as number) > maximum) {
    throw new InputValidationError("Expected an integer in range.", `${path}.${key}`);
  }

  return candidate as number;
}

export function realtimeTargetFor(
  purpose: RealtimePurpose,
  matchId?: string,
): RealtimeTarget {
  if (purpose === "game") {
    if (!matchId || !MATCH_ID_PATTERN.test(matchId)) {
      throw new InputValidationError("A valid matchId is required for game tickets.", "$.matchId");
    }
    return `game-room:${matchId}`;
  }

  if (matchId !== undefined) {
    throw new InputValidationError("matchId is only allowed for game tickets.", "$.matchId");
  }
  return "matchmaker:global";
}

export function parseRealtimeTicketRequest(value: unknown): RealtimeTicketRequest {
  const record = requireRecord(value);
  assertExactKeys(record, ["purpose"], ["matchId"]);
  const purpose = requireString(record, "purpose") as RealtimePurpose;

  if (purpose !== "lobby" && purpose !== "queue" && purpose !== "game") {
    throw new InputValidationError("Unsupported realtime purpose.", "$.purpose");
  }

  const matchId = optionalString(
    record,
    "matchId",
    { minLength: 8, maxLength: 96, pattern: MATCH_ID_PATTERN, trimmed: true },
  );
  realtimeTargetFor(purpose, matchId);
  return matchId === undefined ? { purpose } : { purpose, matchId };
}

export function parseRealtimeTicketClaims(value: unknown): RealtimeTicketClaims {
  const record = requireRecord(value);
  assertExactKeys(
    record,
    ["v", "userId", "sessionId", "purpose", "target", "nonce", "iat", "exp"],
    ["matchId"],
  );

  const version = requireInteger(record, "v", 1, 1);
  if (version !== 1) {
    throw new InputValidationError("Unsupported ticket version.", "$.v");
  }

  const userId = requireString(record, "userId", {
    minLength: 3,
    maxLength: 255,
    pattern: ENTITY_ID_PATTERN,
  });
  const sessionId = requireString(record, "sessionId", {
    minLength: 3,
    maxLength: 255,
    pattern: ENTITY_ID_PATTERN,
  });
  const purpose = requireString(record, "purpose") as RealtimePurpose;
  if (purpose !== "lobby" && purpose !== "queue" && purpose !== "game") {
    throw new InputValidationError("Unsupported realtime purpose.", "$.purpose");
  }
  const matchId = optionalString(record, "matchId", {
    minLength: 8,
    maxLength: 96,
    pattern: MATCH_ID_PATTERN,
    trimmed: true,
  });
  const expectedTarget = realtimeTargetFor(purpose, matchId);
  const target = requireString(record, "target", {
    minLength: 1,
    maxLength: 112,
    trimmed: true,
  }) as RealtimeTarget;
  if (target !== expectedTarget) {
    throw new InputValidationError("Ticket target does not match its purpose.", "$.target");
  }

  const nonce = requireString(record, "nonce", {
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const iat = requireInteger(record, "iat", 0);
  const exp = requireInteger(record, "exp", 0);
  if (exp - iat !== REALTIME_TICKET_TTL_SECONDS) {
    throw new InputValidationError("Ticket lifetime must be exactly 45 seconds.", "$.exp");
  }

  return {
    v: 1,
    userId,
    sessionId,
    purpose,
    target,
    ...(matchId === undefined ? {} : { matchId }),
    nonce,
    iat,
    exp,
  };
}
