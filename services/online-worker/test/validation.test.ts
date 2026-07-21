import assert from "node:assert/strict";
import { test } from "node:test";

import {
  InputValidationError,
  parseRealtimeTicketRequest,
  realtimeTargetFor,
} from "../src/validation";

const MATCH_ID = "11111111-1111-4111-8111-111111111111";

test("parses only supported realtime ticket request shapes", () => {
  assert.deepEqual(parseRealtimeTicketRequest({ purpose: "lobby" }), { purpose: "lobby" });
  assert.deepEqual(parseRealtimeTicketRequest({ purpose: "queue" }), { purpose: "queue" });
  assert.deepEqual(parseRealtimeTicketRequest({ purpose: "game", matchId: MATCH_ID }), {
    purpose: "game",
    matchId: MATCH_ID,
  });
  assert.equal(realtimeTargetFor("game", MATCH_ID), `game-room:${MATCH_ID}`);
});

test("rejects missing rooms, rooms on non-game tickets, and unknown input fields", () => {
  assert.throws(() => parseRealtimeTicketRequest({ purpose: "game" }), InputValidationError);
  assert.throws(
    () => parseRealtimeTicketRequest({ purpose: "queue", matchId: MATCH_ID }),
    InputValidationError,
  );
  assert.throws(
    () => parseRealtimeTicketRequest({ purpose: "lobby", admin: true }),
    InputValidationError,
  );
  assert.throws(() => parseRealtimeTicketRequest({ purpose: "other" }), InputValidationError);
});
