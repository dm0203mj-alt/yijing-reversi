import {
  InputValidationError,
  parseRealtimeTicketClaims,
  REALTIME_TICKET_TTL_SECONDS,
  realtimeTargetFor,
  type RealtimePurpose,
  type RealtimeTicketClaims,
  type RealtimeTarget,
} from "./validation";

const TICKET_HEADER = Object.freeze({ alg: "HS256", typ: "YJRT", v: 1 });
const MAX_TICKET_LENGTH = 4096;
const MIN_SECRET_BYTES = 32;

export type RealtimeTicketErrorCode =
  | "invalid_ticket"
  | "ticket_expired"
  | "ticket_not_yet_valid"
  | "ticket_scope_mismatch"
  | "ticket_replayed";

export class RealtimeTicketError extends Error {
  constructor(
    readonly code: RealtimeTicketErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RealtimeTicketError";
  }
}

export class RealtimeTicketConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RealtimeTicketConfigurationError";
  }
}

export interface IssueRealtimeTicketInput {
  userId: string;
  sessionId: string;
  purpose: RealtimePurpose;
  matchId?: string;
}

export interface IssuedRealtimeTicket {
  ticket: string;
  expiresAt: number;
  expiresIn: typeof REALTIME_TICKET_TTL_SECONDS;
  claims: RealtimeTicketClaims;
}

export interface ExpectedRealtimeTicketScope {
  purpose: RealtimePurpose;
  target: RealtimeTarget;
  matchId?: string;
  userId?: string;
  sessionId?: string;
}

interface TicketCryptoOptions {
  secret: string;
  now?: () => number;
  subtle?: SubtleCrypto;
}

export interface IssueRealtimeTicketOptions extends TicketCryptoOptions {
  randomUUID?: () => string;
}

export interface VerifyRealtimeTicketOptions extends TicketCryptoOptions {
  expected?: ExpectedRealtimeTicketScope;
}

export interface TicketNonceStore {
  consumeOnce(nonce: string, expiresAt: number): Promise<boolean>;
}

export interface ConsumeRealtimeTicketOptions extends VerifyRealtimeTicketOptions {
  nonceStore: TicketNonceStore;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value: string): Uint8Array {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new RealtimeTicketError("invalid_ticket", "Ticket encoding is invalid.");
  }
  const paddingLength = (4 - (value.length % 4)) % 4;
  const encoded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(paddingLength);

  try {
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    if (encodeBase64Url(bytes) !== value) {
      throw new Error("Non-canonical encoding");
    }
    return bytes;
  } catch (error) {
    if (error instanceof RealtimeTicketError) {
      throw error;
    }
    throw new RealtimeTicketError("invalid_ticket", "Ticket encoding is invalid.");
  }
}

function encodeJson(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeJson(value: string): unknown {
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(value));
    return JSON.parse(json) as unknown;
  } catch (error) {
    if (error instanceof RealtimeTicketError) {
      throw error;
    }
    throw new RealtimeTicketError("invalid_ticket", "Ticket payload is invalid.");
  }
}

async function importHmacKey(secret: string, subtle: SubtleCrypto): Promise<CryptoKey> {
  const bytes = new TextEncoder().encode(secret);
  if (bytes.byteLength < MIN_SECRET_BYTES) {
    throw new RealtimeTicketConfigurationError(
      "TICKET_SIGNING_SECRET must contain at least 32 UTF-8 bytes.",
    );
  }
  return subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function defaultSubtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) {
    throw new RealtimeTicketConfigurationError("Web Crypto is unavailable.");
  }
  return globalThis.crypto.subtle;
}

function assertExpectedScope(
  claims: RealtimeTicketClaims,
  expected: ExpectedRealtimeTicketScope,
): void {
  if (
    claims.purpose !== expected.purpose ||
    claims.target !== expected.target ||
    claims.matchId !== expected.matchId ||
    (expected.userId !== undefined && claims.userId !== expected.userId) ||
    (expected.sessionId !== undefined && claims.sessionId !== expected.sessionId)
  ) {
    throw new RealtimeTicketError(
      "ticket_scope_mismatch",
      "Ticket does not grant access to this realtime target.",
    );
  }
}

export async function issueRealtimeTicket(
  input: IssueRealtimeTicketInput,
  options: IssueRealtimeTicketOptions,
): Promise<IssuedRealtimeTicket> {
  const now = options.now ?? Date.now;
  const randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  const issuedAt = Math.floor(now() / 1000);
  const target = realtimeTargetFor(input.purpose, input.matchId);
  const unvalidatedClaims = {
    v: 1,
    userId: input.userId,
    sessionId: input.sessionId,
    purpose: input.purpose,
    target,
    ...(input.matchId === undefined ? {} : { matchId: input.matchId }),
    nonce: randomUUID(),
    iat: issuedAt,
    exp: issuedAt + REALTIME_TICKET_TTL_SECONDS,
  };
  const claims = parseRealtimeTicketClaims(unvalidatedClaims);
  const encodedHeader = encodeJson(TICKET_HEADER);
  const encodedPayload = encodeJson(claims);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const subtle = options.subtle ?? defaultSubtle();
  const key = await importHmacKey(options.secret, subtle);
  const signature = await subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  const ticket = `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;

  return {
    ticket,
    expiresAt: claims.exp,
    expiresIn: REALTIME_TICKET_TTL_SECONDS,
    claims,
  };
}

export async function verifyRealtimeTicket(
  ticket: string,
  options: VerifyRealtimeTicketOptions,
): Promise<RealtimeTicketClaims> {
  if (!ticket || ticket.length > MAX_TICKET_LENGTH) {
    throw new RealtimeTicketError("invalid_ticket", "Ticket is invalid.");
  }
  const parts = ticket.split(".");
  if (parts.length !== 3) {
    throw new RealtimeTicketError("invalid_ticket", "Ticket is invalid.");
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new RealtimeTicketError("invalid_ticket", "Ticket is invalid.");
  }

  const header = decodeJson(encodedHeader);
  if (
    typeof header !== "object" ||
    header === null ||
    Array.isArray(header) ||
    (header as Record<string, unknown>).alg !== TICKET_HEADER.alg ||
    (header as Record<string, unknown>).typ !== TICKET_HEADER.typ ||
    (header as Record<string, unknown>).v !== TICKET_HEADER.v ||
    Object.keys(header).length !== 3
  ) {
    throw new RealtimeTicketError("invalid_ticket", "Ticket header is invalid.");
  }

  const subtle = options.subtle ?? defaultSubtle();
  const key = await importHmacKey(options.secret, subtle);
  const signature = new Uint8Array(decodeBase64Url(encodedSignature)).buffer;
  const validSignature = await subtle.verify(
    "HMAC",
    key,
    signature,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!validSignature) {
    throw new RealtimeTicketError("invalid_ticket", "Ticket signature is invalid.");
  }

  let claims: RealtimeTicketClaims;
  try {
    claims = parseRealtimeTicketClaims(decodeJson(encodedPayload));
  } catch (error) {
    if (error instanceof InputValidationError) {
      throw new RealtimeTicketError("invalid_ticket", "Ticket claims are invalid.");
    }
    throw error;
  }

  const currentTime = Math.floor((options.now ?? Date.now)() / 1000);
  if (claims.iat > currentTime) {
    throw new RealtimeTicketError("ticket_not_yet_valid", "Ticket is not yet valid.");
  }
  if (claims.exp <= currentTime) {
    throw new RealtimeTicketError("ticket_expired", "Ticket has expired.");
  }
  if (options.expected) {
    assertExpectedScope(claims, options.expected);
  }
  return claims;
}

export async function consumeRealtimeTicket(
  ticket: string,
  options: ConsumeRealtimeTicketOptions,
): Promise<RealtimeTicketClaims> {
  const claims = await verifyRealtimeTicket(ticket, options);
  if (!(await options.nonceStore.consumeOnce(claims.nonce, claims.exp))) {
    throw new RealtimeTicketError("ticket_replayed", "Ticket has already been consumed.");
  }
  return claims;
}
