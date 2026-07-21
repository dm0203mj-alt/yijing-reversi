import assert from "node:assert/strict";
import test from "node:test";

import {
  parseBoardMask,
  parseClientCommand,
  parseServerEvent,
  ProtocolValidationError,
} from "../lib/online/protocol";

const base = {
  v: 1,
  commandId: "command_0001",
  sentAt: 1,
};

test("parses a valid authoritative move command", () => {
  assert.deepEqual(
    parseClientCommand({
      ...base,
      type: "move.submit",
      payload: { matchId: "match_0001", expectedRevision: 4, index: 19 },
    }),
    {
      ...base,
      type: "move.submit",
      payload: { matchId: "match_0001", expectedRevision: 4, index: 19 },
    },
  );
});

test("validates friend invitations and bounded presence queries", () => {
  assert.deepEqual(
    parseClientCommand({
      ...base,
      type: "friend.invite",
      payload: { playerId: "PLAYER02", roomCode: "ABC234", turnDurationMs: 30_000 },
    }),
    {
      ...base,
      type: "friend.invite",
      payload: { playerId: "PLAYER02", roomCode: "ABC234", turnDurationMs: 30_000 },
    },
  );
  assert.deepEqual(
    parseClientCommand({
      ...base,
      type: "presence.query",
      payload: { playerIds: ["PLAYER02", "PLAYER02", "PLAYER03"] },
    }).payload,
    { playerIds: ["PLAYER02", "PLAYER03"] },
  );
  assert.throws(
    () =>
      parseClientCommand({
        ...base,
        type: "presence.query",
        payload: {
          playerIds: Array.from(
            { length: 51 },
            (_, index) => `PL${String(index).padStart(6, "0")}`,
          ),
        },
      }),
    ProtocolValidationError,
  );
  assert.throws(
    () =>
      parseClientCommand({
        ...base,
        type: "friend.invite",
        payload: { playerId: "PLAYER02", roomCode: "BAD10I", turnDurationMs: 20_000 },
      }),
    ProtocolValidationError,
  );
});

test("validates friend invite and presence server events", () => {
  const invite = parseServerEvent({
    v: 1,
    type: "friend.invite.received",
    eventId: "event_0001",
    sentAt: 10,
    payload: {
      inviteId: "invite_0001",
      roomCode: "ABC234",
      turnDurationMs: 60_000,
      from: { playerId: "PLAYER01", displayName: "Player One", avatarUrl: null },
    },
  });
  assert.equal(invite.type, "friend.invite.received");

  const presence = parseServerEvent({
    v: 1,
    type: "presence.snapshot",
    eventId: "event_0002",
    sentAt: 11,
    payload: { players: [{ playerId: "PLAYER02", status: "playing" }] },
  });
  assert.equal(presence.type, "presence.snapshot");
  assert.throws(
    () =>
      parseServerEvent({
        v: 1,
        type: "presence.snapshot",
        eventId: "event_0003",
        sentAt: 12,
        payload: { players: [{ playerId: "PLAYER02", status: "away" }] },
      }),
    ProtocolValidationError,
  );
});

test("rejects invalid board masks, revisions, moves, and chat links", () => {
  assert.equal(parseBoardMask("18446744073709551615"), "18446744073709551615");
  assert.throws(() => parseBoardMask("18446744073709551616"), ProtocolValidationError);
  assert.throws(
    () =>
      parseClientCommand({
        ...base,
        type: "move.submit",
        payload: { matchId: "match_0001", expectedRevision: -1, index: 64 },
      }),
    ProtocolValidationError,
  );
  assert.throws(
    () =>
      parseClientCommand({
        ...base,
        type: "chat.send",
        payload: { matchId: "match_0001", text: "请看 https://example.com" },
      }),
    ProtocolValidationError,
  );
});
