import assert from "node:assert/strict";
import test from "node:test";

import {
  applyMove,
  createGameStateFromRows,
  createInitialGameState,
  deserializeGameState,
  getDiscAt,
  getFlips,
  getLegalMoves,
  getMoveHistory,
  getScore,
  passTurn,
  serializeGameState,
  undoLastMove,
} from "../lib/reversi/engine";

test("initial board has the four standard black moves", () => {
  const state = createInitialGameState("initial-test");
  assert.deepEqual(getLegalMoves(state), [19, 26, 37, 44]);
  assert.deepEqual(getScore(state), { black: 2, white: 2, empty: 60 });
});

test("a legal move flips the bracketed line and records notation", () => {
  const start = createInitialGameState("move-test");
  const next = applyMove(start, 19);
  assert.equal(getDiscAt(next, 19), "black");
  assert.equal(getDiscAt(next, 27), "black");
  assert.deepEqual(getScore(next), { black: 4, white: 1, empty: 59 });
  assert.equal(next.turn, "white");
  assert.deepEqual(getMoveHistory(next).map((move) => move.notation), ["D3"]);
  assert.deepEqual(getScore(start), { black: 2, white: 2, empty: 60 }, "input stays immutable");
});

test("one move can flip in all eight directions", () => {
  const state = createGameStateFromRows(
    [
      "........",
      ".B.B.B..",
      "..WWW...",
      ".BW.WB..",
      "..WWW...",
      ".B.B.B..",
      "........",
      "........",
    ],
    "black",
  );
  assert.equal(getFlips(state, 27).length, 8);
  const next = applyMove(state, 27);
  assert.equal(next.white.toString(), "0");
  assert.equal(getScore(next).black, 17);
});

test("illegal moves are rejected without changing state", () => {
  const state = createInitialGameState("illegal-test");
  assert.throws(() => applyMove(state, 0), /not a legal move/);
  assert.throws(() => applyMove(state, 27), /not a legal move/);
  assert.deepEqual(getScore(state), { black: 2, white: 2, empty: 60 });
});

test("an explicit forced pass switches to the player with a legal move", () => {
  const state = createGameStateFromRows(
    [
      ".WBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
    ],
    "white",
  );
  assert.deepEqual(getLegalMoves(state, "white"), []);
  assert.deepEqual(getLegalMoves(state, "black"), [0]);
  const passed = passTurn(state);
  assert.equal(passed.turn, "black");
  assert.equal(passed.consecutivePasses, 1);
  assert.equal(passed.history.at(-1)?.kind, "pass");
});

test("filling the final square ends the game and reports the score", () => {
  const state = createGameStateFromRows(
    [
      ".WBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
      "BBBBBBBB",
    ],
    "black",
  );
  const final = applyMove(state, 0);
  assert.equal(final.status, "finished");
  assert.deepEqual(final.result, {
    winner: "black",
    black: 64,
    white: 0,
    margin: 64,
    reason: "board-full",
  });
  assert.throws(() => applyMove(final, 0), /finished/);
});

test("undo and BigInt-safe serialization restore an identical state", () => {
  const start = createInitialGameState("roundtrip-test");
  const afterBlack = applyMove(start, 19);
  const afterWhite = applyMove(afterBlack, getLegalMoves(afterBlack)[0] as number);
  const restored = deserializeGameState(JSON.parse(JSON.stringify(serializeGameState(afterWhite))));
  assert.deepEqual(restored, afterWhite);

  const undone = undoLastMove(restored);
  assert.deepEqual(undone, afterBlack);
  assert.notEqual(undone.history, restored.history);
});

test("applyMove automatically resolves a pass before game end", () => {
  let state = createInitialGameState("auto-pass-test");
  let sawAutomaticPassBeforeEnd = false;
  for (let ply = 0; ply < 60 && state.status === "playing"; ply += 1) {
    const legal = getLegalMoves(state);
    assert.ok(legal.length > 0, "engine should already have resolved forced passes");
    state = applyMove(state, legal[0] as number);
    sawAutomaticPassBeforeEnd ||=
      state.history.at(-1)?.autoPassed !== null && state.status === "playing";
  }
  assert.ok(
    sawAutomaticPassBeforeEnd,
    "the deterministic full game should exercise automatic passing before its end",
  );
  assert.equal(state.status, "finished");
});
