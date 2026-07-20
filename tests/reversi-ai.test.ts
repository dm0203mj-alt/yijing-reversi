import assert from "node:assert/strict";
import test from "node:test";

import {
  SearchCancelledError,
  countStableEdgeDiscs,
  evaluatePosition,
  findBestMove,
} from "../lib/reversi/ai";
import {
  applyMove,
  createGameStateFromRows,
  createInitialGameState,
  getFlips,
  getLegalMoves,
  type BoardPosition,
} from "../lib/reversi/engine";
import type { GameState } from "../lib/reversi/types";

test("AI chooses a corner over a move that merely flips more discs", () => {
  const position = createGameStateFromRows(
    [
      ".WB.....",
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
  assert.ok(getFlips(position, 27).length > getFlips(position, 0).length);
  const result = findBestMove(position, "easy", { random: () => 0.99 });
  assert.equal(result.move, 0);
  assert.equal(result.reasonCode, "corner");
  assert.match(result.reason, /角点/);
});

test("phase evaluation exposes stable, mobility, danger and parity contributions", () => {
  const position = createGameStateFromRows(
    [
      "BBBBBBB.",
      "BWWWWWW.",
      "BWBBBBW.",
      "BWBWWBW.",
      "BWBBBBW.",
      "BWWWWWW.",
      "BBBBBBB.",
      "........",
    ],
    "black",
  );
  const details = evaluatePosition(position, "black");
  assert.equal(typeof details.stableEdges, "number");
  assert.equal(typeof details.mobility, "number");
  assert.equal(typeof details.opponentMobilityChange, "number");
  assert.equal(typeof details.danger, "number");
  assert.equal(typeof details.parity, "number");
  assert.equal(
    details.total,
    details.cornerControl +
      details.stableEdges +
      details.mobility +
      details.potentialMobility +
      details.frontier +
      details.danger +
      details.positional +
      details.discDifference +
      details.parity,
  );
});

test("stable edge scans stop at the row boundary instead of counting inner-row discs", () => {
  const position = createGameStateFromRows(
    [
      "BBBBBBBB",
      "BB......",
      "........",
      "........",
      "........",
      "........",
      "........",
      "........",
    ],
    "black",
  );
  // The top edge contributes eight stable discs and A2 is stable down the
  // occupied left edge. B2 is interior and must not be reached by H1 + 1.
  assert.equal(countStableEdgeDiscs(position, "black"), 9);
});

test("master search exactly solves a one-empty-square endgame", () => {
  const position = createGameStateFromRows(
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
  const before = { black: position.black, white: position.white, turn: position.turn };
  const result = findBestMove(position, "master", { timeBudgetMs: 250 });
  assert.equal(result.move, 0);
  assert.equal(result.exact, true);
  assert.ok(result.score > 1_000_000);
  assert.deepEqual(
    { black: position.black, white: position.white, turn: position.turn },
    before,
    "search must not mutate its input",
  );
});

function exactMargin(state: GameState, root: "black" | "white"): number {
  if (state.status === "finished") {
    const black = state.result?.black ?? 0;
    const white = state.result?.white ?? 0;
    return root === "black" ? black - white : white - black;
  }
  const values = getLegalMoves(state).map((move) => exactMargin(applyMove(state, move), root));
  return state.turn === root ? Math.max(...values) : Math.min(...values);
}

test("master's 8-empty solver agrees with an independent exhaustive result", () => {
  let position = createInitialGameState("eight-empty-test");
  while (position.status === "playing" && getLegalMoves(position).length && position.history.length < 52) {
    const legal = getLegalMoves(position);
    const chosen = legal[(position.history.length * 7 + 3) % legal.length] as number;
    position = applyMove(position, chosen);
  }
  assert.equal(64 - position.history.length - 4, 8);
  const root = position.turn;
  const legal = getLegalMoves(position);
  const expected = Math.max(...legal.map((move) => exactMargin(applyMove(position, move), root)));
  const result = findBestMove(position, "master", { timeBudgetMs: 2_000 });
  assert.equal(result.exact, true);
  assert.equal(exactMargin(applyMove(position, result.move as number), root), expected);
});

test("deadline returns a legal last-completed-depth fallback", () => {
  const position = createInitialGameState("deadline-test");
  let tick = 0;
  const result = findBestMove(position, "advanced", {
    timeBudgetMs: 5,
    now: () => {
      const current = tick;
      tick += 10;
      return current;
    },
  });
  assert.ok(getLegalMoves(position).includes(result.move as number));
  assert.equal(result.timedOut, true);
  assert.equal(result.depth, 0);
});

test("cooperative cancellation is surfaced instead of returning a stale move", () => {
  const position = createInitialGameState("cancel-test");
  assert.throws(
    () => findBestMove(position, "master", { shouldCancel: () => true }),
    SearchCancelledError,
  );
});

function createRandomPositions(count: number): GameState[] {
  let seed = 0x6d2b79f5;
  const random = () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 1 | seed) + 0x9e3779b9) | 0;
    seed ^= seed + Math.imul(seed ^ (seed >>> 7), 61 | seed);
    return ((seed ^ (seed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const positions: GameState[] = [];
  let gameNumber = 0;
  while (positions.length < count) {
    let state = createInitialGameState(`random-${gameNumber}`);
    while (state.status === "playing" && positions.length < count) {
      positions.push(state);
      const legal = getLegalMoves(state);
      const move = legal[Math.floor(random() * legal.length)];
      assert.notEqual(move, undefined);
      state = applyMove(state, move as number);
    }
    gameNumber += 1;
  }
  return positions;
}

test("AI returns only legal moves across 1,000 randomized legal positions", () => {
  const positions = createRandomPositions(1_000);
  for (const position of positions) {
    const before: BoardPosition = { black: position.black, white: position.white, turn: position.turn };
    const result = findBestMove(position, "easy", { random: () => 0.42 });
    assert.ok(getLegalMoves(position).includes(result.move as number));
    assert.deepEqual(
      { black: position.black, white: position.white, turn: position.turn },
      before,
    );
  }
});

function seededRandom(seedInput: number): () => number {
  let seed = seedInput >>> 0;
  return () => {
    seed += 0x6d2b79f5;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function playStrengthMatch(masterColor: "black" | "white", seed: number): number {
  let state = createInitialGameState(`strength-${masterColor}-${seed}`);
  const easyRandom = seededRandom(seed);

  while (state.status === "playing") {
    const result =
      state.turn === masterColor
        ? findBestMove(state, "master", {
            maxDepth: 3,
            timeBudgetMs: 2_000,
            // A fixed clock plus fixed depth makes this a deterministic strength
            // regression instead of a benchmark of the current machine.
            now: () => 0,
          })
        : findBestMove(state, "easy", { random: easyRandom });
    assert.notEqual(result.move, null);
    assert.ok(getLegalMoves(state).includes(result.move as number));
    state = applyMove(state, result.move as number);
  }

  const black = state.result?.black ?? 0;
  const white = state.result?.white ?? 0;
  return masterColor === "black" ? black - white : white - black;
}

test("fixed-seed color-paired matches give master at least a 75% win rate over easy", (context) => {
  const seeds = [0x10203, 0x51a7e, 0xc0ffee, 0xdecade];
  const margins = seeds.flatMap((seed) => [
    playStrengthMatch("black", seed),
    playStrengthMatch("white", seed),
  ]);
  const wins = margins.filter((margin) => margin > 0).length;
  const totalMargin = margins.reduce((sum, margin) => sum + margin, 0);
  context.diagnostic(
    `master results: ${wins}/${margins.length} wins, ${totalMargin >= 0 ? "+" : ""}${totalMargin} aggregate discs (${margins.join(", ")})`,
  );
  assert.ok(wins / margins.length >= 0.75, `master margins were ${margins.join(", ")}`);
  assert.ok(totalMargin > 0, `master aggregate margin must be positive; got ${totalMargin}`);
});
