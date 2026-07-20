import {
  BOARD_CELLS,
  BOARD_SIZE,
  type AIResult,
  type Difficulty,
  type EvaluationBreakdown,
  type HintReasonCode,
  type Player,
} from "./types";
import {
  FULL_BOARD_MASK,
  bitAt,
  getEmptyCount,
  getFlips,
  getLegalMoves,
  getPlayerBoard,
  getScore,
  opponent,
  popcount,
  type BoardPosition,
} from "./engine";

export interface SearchPosition extends BoardPosition {
  turn: Player;
}

export interface SearchOptions {
  timeBudgetMs?: number;
  maxDepth?: number;
  /** Injectable clocks and random values keep the engine deterministic in tests. */
  now?: () => number;
  random?: () => number;
  shouldCancel?: () => boolean;
}

interface SearchContext {
  deadline: number;
  now: () => number;
  shouldCancel: () => boolean;
  nodes: number;
  table: Map<string, TranspositionEntry>;
  killers: number[][];
  history: Map<string, number>;
}

interface TranspositionEntry {
  depth: number;
  score: number;
  flag: "exact" | "lower" | "upper";
  bestMove: number | null;
}

interface RootResult {
  move: number;
  score: number;
}

const ZERO = BigInt(0);
const INF = 2_000_000_000;
const WIN_SCORE = 1_000_000;
const CORNERS = [0, 7, 56, 63] as const;
const CORNER_ADJACENCY: ReadonlyArray<readonly [number, readonly number[]]> = [
  [0, [1, 8, 9]],
  [7, [6, 14, 15]],
  [56, [48, 49, 57]],
  [63, [54, 55, 62]],
];

const POSITION_WEIGHTS = [
  120, -25, 20, 8, 8, 20, -25, 120,
  -25, -45, -5, -5, -5, -5, -45, -25,
  20, -5, 12, 3, 3, 12, -5, 20,
  8, -5, 3, 2, 2, 3, -5, 8,
  8, -5, 3, 2, 2, 3, -5, 8,
  20, -5, 12, 3, 3, 12, -5, 20,
  -25, -45, -5, -5, -5, -5, -45, -25,
  120, -25, 20, 8, 8, 20, -25, 120,
] as const;

const DEFAULT_BUDGET: Record<Difficulty, number> = {
  easy: 120,
  advanced: 550,
  master: 1_850,
};

export class SearchCancelledError extends Error {
  constructor() {
    super("Reversi search cancelled");
    this.name = "SearchCancelledError";
  }
}

class SearchTimeoutError extends Error {
  constructor() {
    super("Reversi search deadline reached");
    this.name = "SearchTimeoutError";
  }
}

function defaultNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function occupiedBy(position: BoardPosition, player: Player, index: number): boolean {
  return (getPlayerBoard(position, player) & bitAt(index)) !== ZERO;
}

function emptyAt(position: BoardPosition, index: number): boolean {
  return ((position.black | position.white) & bitAt(index)) === ZERO;
}

function countCorners(position: BoardPosition, player: Player): number {
  return CORNERS.reduce<number>(
    (count, square) => count + (occupiedBy(position, player, square) ? 1 : 0),
    0,
  );
}

/** Counts the certainly stable edge runs connected to occupied corners. */
export function countStableEdgeDiscs(position: BoardPosition, player: Player): number {
  const stable = new Set<number>();
  const addRun = (start: number, step: number) => {
    // Every ray is exactly one of the four eight-square board edges. Limiting
    // its length prevents horizontal +1/-1 scans from wrapping into the next
    // row even though the resulting row-major index is still between 0 and 63.
    for (let offset = 0; offset < BOARD_SIZE; offset += 1) {
      const square = start + step * offset;
      if (!occupiedBy(position, player, square)) break;
      stable.add(square);
    }
  };

  if (occupiedBy(position, player, 0)) {
    addRun(0, 1);
    addRun(0, BOARD_SIZE);
  }
  if (occupiedBy(position, player, 7)) {
    addRun(7, -1);
    addRun(7, BOARD_SIZE);
  }
  if (occupiedBy(position, player, 56)) {
    addRun(56, 1);
    addRun(56, -BOARD_SIZE);
  }
  if (occupiedBy(position, player, 63)) {
    addRun(63, -1);
    addRun(63, -BOARD_SIZE);
  }
  return stable.size;
}

function countDangerDiscs(position: BoardPosition, player: Player): number {
  let count = 0;
  for (const [corner, adjacent] of CORNER_ADJACENCY) {
    if (!emptyAt(position, corner)) continue;
    for (const square of adjacent) if (occupiedBy(position, player, square)) count += 1;
  }
  return count;
}

function neighbours(index: number): number[] {
  const row = Math.floor(index / BOARD_SIZE);
  const col = index % BOARD_SIZE;
  const result: number[] = [];
  for (let rowStep = -1; rowStep <= 1; rowStep += 1) {
    for (let colStep = -1; colStep <= 1; colStep += 1) {
      if (rowStep === 0 && colStep === 0) continue;
      const nextRow = row + rowStep;
      const nextCol = col + colStep;
      if (nextRow >= 0 && nextRow < BOARD_SIZE && nextCol >= 0 && nextCol < BOARD_SIZE) {
        result.push(nextRow * BOARD_SIZE + nextCol);
      }
    }
  }
  return result;
}

function countFrontierDiscs(position: BoardPosition, player: Player): number {
  let count = 0;
  for (let index = 0; index < BOARD_CELLS; index += 1) {
    if (!occupiedBy(position, player, index)) continue;
    if (neighbours(index).some((square) => emptyAt(position, square))) count += 1;
  }
  return count;
}

function countPotentialMobility(position: BoardPosition, player: Player): number {
  const opposing = opponent(player);
  let count = 0;
  for (let index = 0; index < BOARD_CELLS; index += 1) {
    if (!emptyAt(position, index)) continue;
    if (neighbours(index).some((square) => occupiedBy(position, opposing, square))) count += 1;
  }
  return count;
}

function positionalDifference(position: BoardPosition, player: Player): number {
  const opposing = opponent(player);
  let total = 0;
  for (let index = 0; index < BOARD_CELLS; index += 1) {
    if (occupiedBy(position, player, index)) total += POSITION_WEIGHTS[index] ?? 0;
    else if (occupiedBy(position, opposing, index)) total -= POSITION_WEIGHTS[index] ?? 0;
  }
  return total;
}

/**
 * Phase-aware evaluation. Every field is already signed and weighted from the
 * requested player's perspective, so UI hints can explain the actual decision.
 */
export function evaluatePosition(
  position: SearchPosition,
  perspective: Player = position.turn,
): EvaluationBreakdown {
  const opposing = opponent(perspective);
  const score = getScore(position);
  const occupied = score.black + score.white;
  const empties = score.empty;
  const late = empties < 12;
  const opening = occupied < 20;

  const weights = opening
    ? { corner: 120, stable: 24, mobility: 18, potential: 7, frontier: 11, danger: 72, position: 3, disc: -2, parity: 0 }
    : late
      ? { corner: 190, stable: 95, mobility: 42, potential: 6, frontier: 5, danger: 70, position: 5, disc: 20, parity: 18 }
      : { corner: 150, stable: 54, mobility: 27, potential: 9, frontier: 10, danger: 88, position: 5, disc: 2, parity: 4 };

  const mine = popcount(getPlayerBoard(position, perspective));
  const theirs = popcount(getPlayerBoard(position, opposing));
  const myMobility = getLegalMoves(position, perspective).length;
  const theirMobility = getLegalMoves(position, opposing).length;
  const parityFavorsPerspective = (empties % 2 === 1) === (position.turn === perspective);

  const result: EvaluationBreakdown = {
    cornerControl: (countCorners(position, perspective) - countCorners(position, opposing)) * weights.corner,
    stableEdges:
      (countStableEdgeDiscs(position, perspective) - countStableEdgeDiscs(position, opposing)) * weights.stable,
    mobility: (myMobility - theirMobility) * weights.mobility,
    opponentMobilityChange: 0,
    potentialMobility:
      (countPotentialMobility(position, perspective) - countPotentialMobility(position, opposing)) *
      weights.potential,
    frontier:
      (countFrontierDiscs(position, opposing) - countFrontierDiscs(position, perspective)) * weights.frontier,
    danger: (countDangerDiscs(position, opposing) - countDangerDiscs(position, perspective)) * weights.danger,
    positional: positionalDifference(position, perspective) * weights.position,
    discDifference: (mine - theirs) * weights.disc,
    parity: weights.parity === 0 ? 0 : parityFavorsPerspective ? weights.parity : -weights.parity,
    total: 0,
  };
  result.total =
    result.cornerControl +
    result.stableEdges +
    result.mobility +
    result.potentialMobility +
    result.frontier +
    result.danger +
    result.positional +
    result.discDifference +
    result.parity;
  return result;
}

function terminalScore(position: SearchPosition, perspective: Player): number {
  const mine = popcount(getPlayerBoard(position, perspective));
  const theirs = popcount(getPlayerBoard(position, opponent(perspective)));
  const difference = mine - theirs;
  if (difference === 0) return 0;
  return Math.sign(difference) * WIN_SCORE + difference * 100;
}

function play(position: SearchPosition, move: number): SearchPosition {
  const player = position.turn;
  const flips = getFlips(position, move, player);
  if (flips.length === 0) throw new Error(`AI attempted illegal move ${move}`);
  let flipMask = ZERO;
  for (const index of flips) flipMask |= bitAt(index);
  const moveMask = bitAt(move);
  if (player === "black") {
    return {
      black: position.black | flipMask | moveMask,
      white: position.white & ~flipMask & FULL_BOARD_MASK,
      turn: "white",
    };
  }
  return {
    black: position.black & ~flipMask & FULL_BOARD_MASK,
    white: position.white | flipMask | moveMask,
    turn: "black",
  };
}

function switchTurn(position: SearchPosition): SearchPosition {
  return { black: position.black, white: position.white, turn: opponent(position.turn) };
}

function positionKey(position: SearchPosition): string {
  return `${position.black.toString(16)}:${position.white.toString(16)}:${position.turn}`;
}

function checkAbort(context: SearchContext): void {
  if (context.shouldCancel()) throw new SearchCancelledError();
  if (context.now() >= context.deadline) throw new SearchTimeoutError();
}

function emptyRegionSize(position: SearchPosition, start: number): number {
  const seen = new Set<number>();
  const pending = [start];
  while (pending.length) {
    const square = pending.pop();
    if (square === undefined || seen.has(square) || !emptyAt(position, square)) continue;
    seen.add(square);
    const row = Math.floor(square / BOARD_SIZE);
    const col = square % BOARD_SIZE;
    if (row > 0) pending.push(square - BOARD_SIZE);
    if (row < BOARD_SIZE - 1) pending.push(square + BOARD_SIZE);
    if (col > 0) pending.push(square - 1);
    if (col < BOARD_SIZE - 1) pending.push(square + 1);
  }
  return seen.size;
}

function orderMoves(
  position: SearchPosition,
  moves: number[],
  context: SearchContext,
  ply: number,
  transpositionMove: number | null,
): number[] {
  const killers = context.killers[ply] ?? [];
  const endgame = getEmptyCount(position) <= 12;
  return moves
    .map((move) => {
      let rank = (POSITION_WEIGHTS[move] ?? 0) * 20;
      if (move === transpositionMove) rank += 1_000_000;
      if (CORNERS.includes(move as (typeof CORNERS)[number])) rank += 500_000;
      const killerIndex = killers.indexOf(move);
      if (killerIndex >= 0) rank += 80_000 - killerIndex * 5_000;
      rank += context.history.get(`${position.turn}:${move}`) ?? 0;
      rank += getFlips(position, move, position.turn).length * (endgame ? 8 : -2);
      if (endgame && emptyRegionSize(position, move) % 2 === 1) rank += 2_000;
      return { move, rank };
    })
    .sort((left, right) => right.rank - left.rank)
    .map(({ move }) => move);
}

function rememberKiller(context: SearchContext, ply: number, move: number, depth: number, player: Player): void {
  const current = context.killers[ply] ?? [];
  if (current[0] !== move) context.killers[ply] = [move, ...current.filter((item) => item !== move)].slice(0, 2);
  const key = `${player}:${move}`;
  context.history.set(key, Math.min(250_000, (context.history.get(key) ?? 0) + depth * depth * 8));
}

function negamax(
  position: SearchPosition,
  depth: number,
  alphaInput: number,
  beta: number,
  passed: boolean,
  ply: number,
  context: SearchContext,
): number {
  context.nodes += 1;
  checkAbort(context);

  const moves = getLegalMoves(position, position.turn);
  if (moves.length === 0) {
    if (passed || (position.black | position.white) === FULL_BOARD_MASK) {
      return terminalScore(position, position.turn);
    }
    return -negamax(switchTurn(position), depth, -beta, -alphaInput, true, ply + 1, context);
  }
  if (depth <= 0) return evaluatePosition(position, position.turn).total;

  const key = positionKey(position);
  const cached = context.table.get(key);
  let alpha = alphaInput;
  if (cached && cached.depth >= depth) {
    if (cached.flag === "exact") return cached.score;
    if (cached.flag === "lower") alpha = Math.max(alpha, cached.score);
    else if (cached.flag === "upper" && cached.score <= alpha) return cached.score;
    if (alpha >= beta) return cached.score;
  }

  const ordered = orderMoves(position, moves, context, ply, cached?.bestMove ?? null);
  let bestScore = -INF;
  let bestMove: number | null = null;
  let first = true;

  for (const move of ordered) {
    const child = play(position, move);
    let score: number;
    if (first) {
      score = -negamax(child, depth - 1, -beta, -alpha, false, ply + 1, context);
      first = false;
    } else {
      score = -negamax(child, depth - 1, -alpha - 1, -alpha, false, ply + 1, context);
      if (score > alpha && score < beta) {
        score = -negamax(child, depth - 1, -beta, -alpha, false, ply + 1, context);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestMove = move;
    }
    alpha = Math.max(alpha, score);
    if (alpha >= beta) {
      rememberKiller(context, ply, move, depth, position.turn);
      break;
    }
  }

  const flag: TranspositionEntry["flag"] =
    bestScore <= alphaInput ? "upper" : bestScore >= beta ? "lower" : "exact";
  if (context.table.size > 180_000) context.table.clear();
  context.table.set(key, { depth, score: bestScore, flag, bestMove });
  return bestScore;
}

function searchRoot(position: SearchPosition, depth: number, context: SearchContext): RootResult {
  checkAbort(context);
  const legal = getLegalMoves(position, position.turn);
  if (legal.length === 0) throw new Error("Cannot search a root position without a legal move");
  const cached = context.table.get(positionKey(position));
  const ordered = orderMoves(position, legal, context, 0, cached?.bestMove ?? null);
  let alpha = -INF;
  const beta = INF;
  let bestMove = ordered[0] as number;
  let bestScore = -INF;
  let first = true;

  for (const move of ordered) {
    const child = play(position, move);
    let score: number;
    if (first) {
      score = -negamax(child, depth - 1, -beta, -alpha, false, 1, context);
      first = false;
    } else {
      score = -negamax(child, depth - 1, -alpha - 1, -alpha, false, 1, context);
      if (score > alpha && score < beta) {
        score = -negamax(child, depth - 1, -beta, -alpha, false, 1, context);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestMove = move;
    }
    alpha = Math.max(alpha, score);
  }

  context.table.set(positionKey(position), {
    depth,
    score: bestScore,
    flag: "exact",
    bestMove,
  });
  return { move: bestMove, score: bestScore };
}

export function getHintReason(
  positionBefore: SearchPosition,
  move: number,
  breakdown: EvaluationBreakdown,
  exact: boolean,
): { reasonCode: HintReasonCode; reason: string } {
  if (CORNERS.includes(move as (typeof CORNERS)[number])) {
    return { reasonCode: "corner", reason: "控制关键角点，棋子将难以被翻转" };
  }
  if (exact) return { reasonCode: "endgame", reason: "残局计算显示，这是当前最优收束" };
  if (breakdown.stableEdges > 0 && breakdown.stableEdges >= breakdown.mobility) {
    return { reasonCode: "stable-edge", reason: "建立稳定边线，巩固不可轻易翻转的棋子" };
  }
  if (
    breakdown.opponentMobilityChange > 0 ||
    breakdown.mobility + breakdown.potentialMobility > 0
  ) {
    return { reasonCode: "mobility", reason: "限制对方行动力，同时保留后续选择" };
  }
  const dangerSquares = new Set(CORNER_ADJACENCY.flatMap(([, adjacent]) => [...adjacent]));
  if (!dangerSquares.has(move) || breakdown.danger >= 0) {
    return { reasonCode: "avoid-danger", reason: "避开角旁危险位，保持局面主动" };
  }
  const flips = getFlips(positionBefore, move, positionBefore.turn).length;
  return {
    reasonCode: "positional",
    reason: flips > 0 ? "改善整体位置，不以当前翻子数量作为唯一目标" : "改善整体位置与后续空间",
  };
}

function createResult(
  position: SearchPosition,
  move: number | null,
  score: number,
  depth: number,
  nodes: number,
  exact: boolean,
  timedOut: boolean,
): AIResult {
  if (move === null) {
    const breakdown = evaluatePosition(position, position.turn);
    return {
      move,
      score,
      depth,
      nodes,
      exact,
      timedOut,
      flipped: [],
      breakdown,
      reasonCode: "endgame",
      reason: exact ? "双方均无合法落点，对局已经结束" : "当前没有合法落点，需要跳过本回合",
    };
  }
  const child = play(position, move);
  const breakdown = evaluatePosition(child, position.turn);
  breakdown.opponentMobilityChange =
    getLegalMoves(position, opponent(position.turn)).length -
    getLegalMoves(child, opponent(position.turn)).length;
  const explanation = getHintReason(position, move, breakdown, exact);
  return {
    move,
    score,
    depth,
    nodes,
    exact,
    timedOut,
    flipped: getFlips(position, move, position.turn),
    breakdown,
    ...explanation,
  };
}

function noMoveResult(position: SearchPosition): AIResult {
  const finished = getLegalMoves(position, opponent(position.turn)).length === 0;
  return createResult(
    position,
    null,
    finished ? terminalScore(position, position.turn) : evaluatePosition(position).total,
    0,
    0,
    finished,
    false,
  );
}

function easyMove(position: SearchPosition, options: SearchOptions): AIResult {
  const legal = getLegalMoves(position, position.turn);
  if (legal.length === 0) return noMoveResult(position);
  const random = options.random ?? Math.random;
  const ranked = legal
    .map((move) => {
      const child = play(position, move);
      const terminal = getLegalMoves(child, child.turn).length === 0 && getLegalMoves(child, position.turn).length === 0;
      return {
        move,
        score: terminal ? terminalScore(child, position.turn) : evaluatePosition(child, position.turn).total,
      };
    })
    .sort((left, right) => right.score - left.score);
  const corners = ranked.filter((candidate) => CORNERS.includes(candidate.move as (typeof CORNERS)[number]));
  const pool = corners.length > 0 ? corners : ranked.slice(0, Math.min(3, ranked.length));
  const chosen = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))] ?? ranked[0];
  if (!chosen) return createResult(position, null, 0, 0, 0, false, false);
  return createResult(position, chosen.move, chosen.score, 1, ranked.length, false, false);
}

/**
 * Iterative-deepening PVS search. A timeout returns the last fully completed
 * iteration; cancellation is deliberately surfaced to the caller.
 */
export function findBestMove(
  position: SearchPosition,
  difficulty: Difficulty = "advanced",
  options: SearchOptions = {},
): AIResult {
  if (difficulty === "easy") return easyMove(position, options);
  const legal = getLegalMoves(position, position.turn);
  if (legal.length === 0) return noMoveResult(position);

  const now = options.now ?? defaultNow;
  const requestedBudget = options.timeBudgetMs ?? DEFAULT_BUDGET[difficulty];
  const budget = Math.max(5, Math.min(5_000, requestedBudget));
  const context: SearchContext = {
    deadline: now() + budget,
    now,
    shouldCancel: options.shouldCancel ?? (() => false),
    nodes: 0,
    table: new Map(),
    killers: [],
    history: new Map(),
  };
  const empties = getEmptyCount(position);
  const requestedMax = options.maxDepth ?? (difficulty === "master" ? Math.min(empties, 16) : Math.min(empties, 10));
  const maxDepth = Math.max(1, requestedMax);

  // Always keep a legal positional fallback, even if a tiny deadline expires.
  const fallback = orderMoves(position, legal, context, 0, null)[0] as number;
  let best: RootResult = {
    move: fallback,
    score: evaluatePosition(play(position, fallback), position.turn).total,
  };
  let completedDepth = 0;
  let timedOut = false;

  try {
    for (let depth = 1; depth <= maxDepth; depth += 1) {
      const iteration = searchRoot(position, depth, context);
      best = iteration;
      completedDepth = depth;
      if (Math.abs(best.score) >= WIN_SCORE && depth >= empties) break;
    }
  } catch (error) {
    if (error instanceof SearchTimeoutError) timedOut = true;
    else throw error;
  }

  // Reaching the number of remaining placements solves the game even when the
  // exact outcome is a draw (whose terminal score is deliberately zero).
  const exact = completedDepth >= empties;
  return createResult(
    position,
    best.move,
    best.score,
    completedDepth,
    context.nodes,
    exact,
    timedOut,
  );
}

export const searchBestMove = findBestMove;
