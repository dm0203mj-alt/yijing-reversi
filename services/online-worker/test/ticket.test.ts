import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";

import {
  consumeRealtimeTicket,
  issueRealtimeTicket,
  RealtimeTicketConfigurationError,
  RealtimeTicketError,
  verifyRealtimeTicket,
  type ExpectedRealtimeTicketScope,
  type TicketNonceStore,
} from "../src/ticket";
import { REALTIME_TICKET_TTL_SECONDS, realtimeTargetFor } from "../src/validation";

const NOW = 1_800_000_000_000;
const SECRET = "ticket-test-secret-".repeat(4);
const NONCE = "00000000-0000-4000-8000-000000000001";
const MATCH_ID = "11111111-1111-4111-8111-111111111111";
const subtle = webcrypto.subtle as unknown as SubtleCrypto;

function issueOptions(now = NOW) {
  return {
    secret: SECRET,
    now: () => now,
    randomUUID: () => NONCE,
    subtle,
  };
}

function verifyOptions(now = NOW) {
  return {
    secret: SECRET,
    now: () => now,
    subtle,
  };
}

function expectedScope(overrides: Partial<ExpectedRealtimeTicketScope> = {}): ExpectedRealtimeTicketScope {
  return {
    purpose: "game",
    target: realtimeTargetFor("game", MATCH_ID),
    matchId: MATCH_ID,
    userId: "user_123",
    sessionId: "sess_123",
    ...overrides,
  };
}

async function expectTicketError(
  promise: Promise<unknown>,
  code: RealtimeTicketError["code"],
): Promise<void> {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof RealtimeTicketError);
    assert.equal(error.code, code);
    return true;
  });
}

test("issues a signed, scoped ticket with an exact 45 second lifetime", async () => {
  const issued = await issueRealtimeTicket(
    {
      userId: "user_123",
      sessionId: "sess_123",
      purpose: "game",
      matchId: MATCH_ID,
    },
    issueOptions(),
  );

  assert.equal(issued.expiresIn, REALTIME_TICKET_TTL_SECONDS);
  assert.equal(issued.claims.exp - issued.claims.iat, 45);
  assert.equal(issued.claims.nonce, NONCE);
  assert.equal(issued.claims.target, `game-room:${MATCH_ID}`);
  assert.equal(issued.ticket.split(".").length, 3);

  const claims = await verifyRealtimeTicket(issued.ticket, {
    ...verifyOptions(),
    expected: expectedScope(),
  });
  assert.deepEqual(claims, issued.claims);
});

test("lobby and queue tickets bind to the singleton matchmaker target", async () => {
  for (const purpose of ["lobby", "queue"] as const) {
    const issued = await issueRealtimeTicket(
      { userId: "user_123", sessionId: "sess_123", purpose },
      issueOptions(),
    );
    assert.equal(issued.claims.target, "matchmaker:global");
    assert.equal(issued.claims.matchId, undefined);
  }
});

test("rejects tampering, expiry, and tickets used before their issue time", async () => {
  const issued = await issueRealtimeTicket(
    { userId: "user_123", sessionId: "sess_123", purpose: "queue" },
    issueOptions(),
  );
  const tampered = `${issued.ticket.slice(0, -1)}${issued.ticket.endsWith("A") ? "B" : "A"}`;

  await expectTicketError(verifyRealtimeTicket(tampered, verifyOptions()), "invalid_ticket");
  await expectTicketError(
    verifyRealtimeTicket(issued.ticket, verifyOptions(NOW + 45_000)),
    "ticket_expired",
  );
  await expectTicketError(
    verifyRealtimeTicket(issued.ticket, verifyOptions(NOW - 1_000)),
    "ticket_not_yet_valid",
  );
});

test("rejects cross-purpose, cross-room, cross-user, and cross-session use", async () => {
  const issued = await issueRealtimeTicket(
    {
      userId: "user_123",
      sessionId: "sess_123",
      purpose: "game",
      matchId: MATCH_ID,
    },
    issueOptions(),
  );
  const otherMatch = "22222222-2222-4222-8222-222222222222";

  await expectTicketError(
    verifyRealtimeTicket(issued.ticket, {
      ...verifyOptions(),
      expected: expectedScope({ purpose: "queue" }),
    }),
    "ticket_scope_mismatch",
  );
  await expectTicketError(
    verifyRealtimeTicket(issued.ticket, {
      ...verifyOptions(),
      expected: expectedScope({ target: realtimeTargetFor("game", otherMatch), matchId: otherMatch }),
    }),
    "ticket_scope_mismatch",
  );
  await expectTicketError(
    verifyRealtimeTicket(issued.ticket, {
      ...verifyOptions(),
      expected: expectedScope({ userId: "user_other" }),
    }),
    "ticket_scope_mismatch",
  );
  await expectTicketError(
    verifyRealtimeTicket(issued.ticket, {
      ...verifyOptions(),
      expected: expectedScope({ sessionId: "sess_other" }),
    }),
    "ticket_scope_mismatch",
  );
});

test("consumes a valid nonce exactly once and does not burn it on scope mismatch", async () => {
  const issued = await issueRealtimeTicket(
    {
      userId: "user_123",
      sessionId: "sess_123",
      purpose: "game",
      matchId: MATCH_ID,
    },
    issueOptions(),
  );
  const used = new Set<string>();
  const nonceStore: TicketNonceStore = {
    async consumeOnce(nonce) {
      if (used.has(nonce)) return false;
      used.add(nonce);
      return true;
    },
  };

  await expectTicketError(
    consumeRealtimeTicket(issued.ticket, {
      ...verifyOptions(),
      expected: expectedScope({ userId: "user_other" }),
      nonceStore,
    }),
    "ticket_scope_mismatch",
  );
  assert.equal(used.size, 0);

  const claims = await consumeRealtimeTicket(issued.ticket, {
    ...verifyOptions(),
    expected: expectedScope(),
    nonceStore,
  });
  assert.equal(claims.nonce, NONCE);
  assert.equal(used.size, 1);

  await expectTicketError(
    consumeRealtimeTicket(issued.ticket, {
      ...verifyOptions(),
      expected: expectedScope(),
      nonceStore,
    }),
    "ticket_replayed",
  );
});

test("refuses signing secrets shorter than 32 UTF-8 bytes", async () => {
  await assert.rejects(
    issueRealtimeTicket(
      { userId: "user_123", sessionId: "sess_123", purpose: "queue" },
      { ...issueOptions(), secret: "too-short" },
    ),
    RealtimeTicketConfigurationError,
  );
});
