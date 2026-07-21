import assert from "node:assert/strict";
import { test } from "node:test";

import { deserializeGameState, getLegalMoves } from "../../../lib/reversi/engine";
import { ONLINE_PROTOCOL_VERSION } from "../../../lib/online/types";
import {
  advanceGameRoomClock,
  createGameRoomState,
  createOnlineGameSnapshot,
  disconnectGraceMs,
  handleGameRoomCommand,
  markRoomSettlementCompleted,
  nextGameRoomAlarm,
  pendingRoomSettlement,
  setRoomPlayerConnection,
  type GameRoomCommand,
  type GameRoomState,
} from "../src/game-room-core";

const NOW = 1_800_000_000_000;
const MATCH_ID = "match_0001";

function createRoom(mode: "ranked" | "casual" | "friend" = "ranked"): GameRoomState {
  return createGameRoomState(
    {
      matchId: MATCH_ID,
      mode,
      players: [
        {
          userId: "user_black",
          playerId: "BLACK001",
          displayName: "Black",
          avatarUrl: null,
          color: "black",
        },
        {
          userId: "user_white",
          playerId: "WHITE001",
          displayName: "White",
          avatarUrl: null,
          color: "white",
        },
      ],
      ...(mode === "friend" ? { turnDurationMs: 60_000 } : {}),
    },
    NOW,
  );
}

function baseCommand<T extends GameRoomCommand["type"], P>(type: T, commandId: string, payload: P) {
  return {
    v: ONLINE_PROTOCOL_VERSION,
    type,
    commandId,
    sentAt: NOW,
    payload,
  };
}

function confirm(commandId: string): Extract<GameRoomCommand, { type: "match.confirm" }> {
  return baseCommand("match.confirm", commandId, { matchId: MATCH_ID });
}

function move(
  commandId: string,
  expectedRevision: number,
  index: number,
): Extract<GameRoomCommand, { type: "move.submit" }> {
  return baseCommand("move.submit", commandId, { matchId: MATCH_ID, expectedRevision, index });
}

function resume(
  commandId: string,
  lastSeenRevision: number,
): Extract<GameRoomCommand, { type: "match.resume" }> {
  return baseCommand("match.resume", commandId, { matchId: MATCH_ID, lastSeenRevision });
}

function resign(
  commandId: string,
  expectedRevision: number,
): Extract<GameRoomCommand, { type: "match.resign" }> {
  return baseCommand("match.resign", commandId, { matchId: MATCH_ID, expectedRevision });
}

function startRoom(source = createRoom()): GameRoomState {
  const black = handleGameRoomCommand(source, "user_black", confirm("confirm_b"), NOW + 1);
  const white = handleGameRoomCommand(
    black.state,
    "user_white",
    confirm("confirm_w"),
    NOW + 2,
  );
  assert.equal(white.state.status, "playing");
  return white.state;
}

test("creates an authoritative serialized initial room with fixed mode timers", () => {
  const ranked = createRoom("ranked");
  const casual = createRoom("casual");
  const friend = createRoom("friend");
  const snapshot = createOnlineGameSnapshot(ranked, NOW);

  assert.equal(ranked.status, "awaiting-confirmation");
  assert.equal(ranked.revision, 0);
  assert.equal(ranked.turnDurationMs, 15_000);
  assert.equal(casual.turnDurationMs, 30_000);
  assert.equal(friend.turnDurationMs, 60_000);
  assert.match(snapshot.blackMask, /^\d+$/);
  assert.match(snapshot.whiteMask, /^\d+$/);
  assert.deepEqual(snapshot.legalMoves, []);
  assert.equal(nextGameRoomAlarm(ranked), NOW + 10_000);
  assert.throws(
    () =>
      createGameRoomState(
        {
          matchId: MATCH_ID,
          mode: "ranked",
          players: [ranked.players.black, ranked.players.white],
          turnDurationMs: 30_000,
        },
        NOW,
      ),
    /fixed/,
  );
});

test("requires both confirmations, then starts the first server deadline", () => {
  const room = createRoom();
  const black = handleGameRoomCommand(room, "user_black", confirm("confirm_b"), NOW + 1);
  assert.equal(black.state.status, "awaiting-confirmation");
  assert.equal(black.state.revision, 1);
  assert.equal(black.response?.kind, "ack");

  const duplicate = handleGameRoomCommand(
    black.state,
    "user_black",
    confirm("confirm_b"),
    NOW + 2,
  );
  assert.equal(duplicate.state.revision, 1);
  assert.equal(duplicate.response?.kind, "ack");

  const white = handleGameRoomCommand(
    duplicate.state,
    "user_white",
    confirm("confirm_w"),
    NOW + 3,
  );
  assert.equal(white.state.status, "playing");
  assert.equal(white.state.revision, 2);
  assert.equal(white.state.turnStartedAt, NOW + 3);
  assert.equal(white.state.deadlineAt, NOW + 15_003);
});

test("accepts only a legal move from the authoritative side and never mutates input", () => {
  const started = startRoom();
  const before = structuredClone(started);
  const game = deserializeGameState(started.game);
  const index = getLegalMoves(game, "black")[0]!;
  const played = handleGameRoomCommand(
    started,
    "user_black",
    move("move_0001", started.revision, index),
    NOW + 100,
  );

  assert.deepEqual(started, before);
  assert.equal(played.response?.kind, "ack");
  assert.equal(played.state.revision, started.revision + 1);
  assert.equal(played.state.moveLog.length, 1);
  assert.equal(played.state.moveLog[0]?.index, index);
  assert.equal(deserializeGameState(played.state.game).turn, "white");

  const wrongTurn = handleGameRoomCommand(
    played.state,
    "user_black",
    move("move_0002", played.state.revision, getLegalMoves(deserializeGameState(played.state.game))[0]!),
    NOW + 200,
  );
  assert.equal(wrongTurn.response?.kind, "reject");
  if (wrongTurn.response?.kind === "reject") assert.equal(wrongTurn.response.code, "not_your_turn");

  const illegal = handleGameRoomCommand(
    played.state,
    "user_white",
    move("move_0003", played.state.revision, index),
    NOW + 200,
  );
  assert.equal(illegal.response?.kind, "reject");
  if (illegal.response?.kind === "reject") assert.equal(illegal.response.code, "illegal_move");
});

test("deduplicates accepted commands and returns a full snapshot for stale revisions", () => {
  const started = startRoom();
  const index = getLegalMoves(deserializeGameState(started.game), "black")[0]!;
  const command = move("move_dedupe", started.revision, index);
  const played = handleGameRoomCommand(started, "user_black", command, NOW + 100);
  const duplicate = handleGameRoomCommand(played.state, "user_black", command, NOW + 200);

  assert.equal(duplicate.state.moveLog.length, 1);
  assert.deepEqual(duplicate.response, played.response);

  const stale = handleGameRoomCommand(
    played.state,
    "user_white",
    move("move_stale", started.revision, index),
    NOW + 200,
  );
  assert.equal(stale.response?.kind, "reject");
  if (stale.response?.kind === "reject") {
    assert.equal(stale.response.code, "stale_revision");
    assert.equal(stale.response.snapshot?.revision, played.state.revision);
    assert.equal(stale.response.snapshot?.moveLog.length, 1);
  }
});

test("resume always returns the latest complete server snapshot", () => {
  const started = startRoom();
  const resumed = handleGameRoomCommand(
    started,
    "user_black",
    resume("resume_01", 0),
    NOW + 100,
  );

  assert.equal(resumed.response?.kind, "snapshot");
  if (resumed.response?.kind === "snapshot") {
    assert.equal(resumed.response.snapshot.revision, started.revision);
    assert.equal(resumed.response.snapshot.blackMask, started.game.black);
    assert.deepEqual(resumed.response.snapshot.timeoutCounts, { black: 0, white: 0 });
  }
});

test("first two timeouts auto-play legal moves and the third timeout forfeits", () => {
  let state = startRoom();
  let automaticMoves = 0;

  for (let step = 0; step < 8 && state.status === "playing"; step += 1) {
    assert.notEqual(state.deadlineAt, null);
    const transition = advanceGameRoomClock(state, state.deadlineAt!, () => 0);
    assert.equal(transition.changed, true);
    if (transition.state.moveLog.length > state.moveLog.length) automaticMoves += 1;
    state = transition.state;
  }

  assert.equal(state.status, "finished");
  assert.equal(state.result?.reason, "timeout");
  assert.ok(state.timeoutCounts.black === 3 || state.timeoutCounts.white === 3);
  assert.ok(automaticMoves >= 4);
  assert.equal(state.deadlineAt, null);
  assert.ok(pendingRoomSettlement(state));

  const completed = markRoomSettlementCompleted(state, NOW + 200_000);
  assert.equal(completed.settlementStatus, "completed");
  assert.equal(pendingRoomSettlement(completed), undefined);
});

test("disconnect grace differs by mode and reconnecting clears the forfeit", () => {
  for (const [mode, grace] of [
    ["ranked", 20_000],
    ["casual", 45_000],
    ["friend", 90_000],
  ] as const) {
    let state = startRoom(createRoom(mode));
    const disconnected = setRoomPlayerConnection(state, "user_black", false, NOW + 100);
    state = disconnected.state;
    assert.equal(disconnectGraceMs(mode), grace);
    assert.equal(state.disconnectDeadlines.black, NOW + 100 + grace);

    const early = advanceGameRoomClock(state, NOW + 99 + grace);
    assert.equal(early.state.status, "playing");

    const reconnected = setRoomPlayerConnection(state, "user_black", true, NOW + 200);
    assert.equal(reconnected.state.disconnectDeadlines.black, null);
    assert.equal(
      advanceGameRoomClock(reconnected.state, NOW + 100 + grace).state.status,
      "playing",
    );

    const again = setRoomPlayerConnection(reconnected.state, "user_black", false, NOW + 300);
    const forfeited = advanceGameRoomClock(again.state, NOW + 300 + grace);
    assert.equal(forfeited.state.status, "finished");
    assert.equal(forfeited.state.result?.reason, "disconnect-forfeit");
    assert.equal(forfeited.state.result?.winner, "white");
  }
});

test("confirmation expiry cancels without scores and resign settles for the opponent", () => {
  const unconfirmed = createRoom();
  const cancelled = advanceGameRoomClock(unconfirmed, unconfirmed.confirmBy);
  assert.equal(cancelled.state.status, "cancelled");
  assert.equal(cancelled.state.result?.reason, "cancelled");
  assert.equal(cancelled.state.result?.winner, null);

  const started = startRoom();
  const resigned = handleGameRoomCommand(
    started,
    "user_black",
    resign("resign_01", started.revision),
    NOW + 100,
  );
  assert.equal(resigned.state.status, "finished");
  assert.equal(resigned.state.result?.reason, "resign");
  assert.equal(resigned.state.result?.winner, "white");
  assert.equal(resigned.settlement?.matchId, MATCH_ID);
});

test("two authoritative players can complete a full legal game", () => {
  let state = startRoom();
  let ply = 0;
  while (state.status === "playing") {
    const game = deserializeGameState(state.game);
    const legal = getLegalMoves(game, game.turn);
    assert.ok(legal.length > 0, "the engine auto-passes before exposing a turn");
    const userId = game.turn === "black" ? "user_black" : "user_white";
    const transition = handleGameRoomCommand(
      state,
      userId,
      move(`full_move_${String(ply).padStart(3, "0")}`, state.revision, legal[0]!),
      NOW + 1_000 + ply,
    );
    assert.equal(transition.response?.kind, "ack");
    state = transition.state;
    ply += 1;
    assert.ok(ply <= 60);
  }
  assert.equal(state.status, "finished");
  assert.ok(state.result);
  assert.equal(state.moveLog.length, ply);
  assert.equal(state.settlementStatus, "pending");
});
