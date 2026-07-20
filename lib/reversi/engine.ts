import {
  BOARD_CELLS,
  BOARD_SIZE,
  type GameResult,
  type GameSnapshot,
  type GameState,
  type HistoryEntry,
  type Move,
  type Player,
  type Score,
  type SerializedGameState,
  type SerializedHistoryEntry,
  type SerializedPosition,
  type SerializedSnapshot,
} from "./types";

const ZERO = BigInt(0);
const ONE = BigInt(1);
export const FULL_BOARD_MASK = (ONE << BigInt(BOARD_CELLS)) - ONE;

const DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, -1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
];

export interface BoardPosition {
  black: bigint;
  white: bigint;
  turn?: Player;
}
export interface LegalMove {
  index: number;
  row: number;
  col: number;
  flipped: number[];
  notation: string;
}

function gameId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `game-${Date.now().toString(36)}-${random}`;
}

export function opponent(player: Player): Player {
  return player === "black" ? "white" : "black";
}

export function bitAt(index: number): bigint {
  if (!Number.isInteger(index) || index < 0 || index >= BOARD_CELLS) {
    throw new RangeError(`Board index must be an integer from 0 to 63; got ${index}`);
  }
  return ONE << BigInt(index);
}

export function rowColToIndex(row: number, col: number): number {
  if (
    !Number.isInteger(row) ||
    !Number.isInteger(col) ||
    row < 0 ||
    row >= BOARD_SIZE ||
    col < 0 ||
    col >= BOARD_SIZE
  ) {
    throw new RangeError(`Row and column must be integers from 0 to 7; got ${row}, ${col}`);
  }
  return row * BOARD_SIZE + col;
}

export function indexToRowCol(index: number): { row: number; col: number } {
  bitAt(index);
  return { row: Math.floor(index / BOARD_SIZE), col: index % BOARD_SIZE };
}

export function indexToNotation(index: number): string {
  const { row, col } = indexToRowCol(index);
  return `${String.fromCharCode(65 + col)}${row + 1}`;
}

export function popcount(value: bigint): number {
  let bits = value & FULL_BOARD_MASK;
  let count = 0;
  while (bits !== ZERO) {
    bits &= bits - ONE;
    count += 1;
  }
  return count;
}

export function getScore(position: Pick<BoardPosition, "black" | "white">): Score {
  const black = popcount(position.black);
  const white = popcount(position.white);
  return { black, white, empty: BOARD_CELLS - black - white };
}

export function getEmptyCount(position: Pick<BoardPosition, "black" | "white">): number {
  return BOARD_CELLS - popcount(position.black | position.white);
}

export function getDiscAt(
  position: Pick<BoardPosition, "black" | "white">,
  index: number,
): Player | null {
  const bit = bitAt(index);
  if ((position.black & bit) !== ZERO) return "black";
  if ((position.white & bit) !== ZERO) return "white";
  return null;
}

export function getPlayerBoard(
  position: Pick<BoardPosition, "black" | "white">,
  player: Player,
): bigint {
  return player === "black" ? position.black : position.white;
}

export function createInitialGameState(id = gameId()): GameState {
  const white = bitAt(rowColToIndex(3, 3)) | bitAt(rowColToIndex(4, 4));
  const black = bitAt(rowColToIndex(3, 4)) | bitAt(rowColToIndex(4, 3));
  return {
    black,
    white,
    turn: "black",
    consecutivePasses: 0,
    status: "playing",
    result: null,
    history: [],
    gameId: id,
  };
}

function inferredPlayer(position: BoardPosition, player?: Player): Player {
  if (player) return player;
  if (position.turn) return position.turn;
  throw new Error("A player is required when the position has no turn field");
}

export function getFlips(
  position: BoardPosition,
  index: number,
  player?: Player,
): number[] {
  const actualPlayer = inferredPlayer(position, player);
  if (getDiscAt(position, index) !== null) return [];

  const { row, col } = indexToRowCol(index);
  const mine = getPlayerBoard(position, actualPlayer);
  const theirs = getPlayerBoard(position, opponent(actualPlayer));
  const flipped: number[] = [];

  for (const [rowStep, colStep] of DIRECTIONS) {
    const ray: number[] = [];
    let nextRow = row + rowStep;
    let nextCol = col + colStep;

    while (
      nextRow >= 0 &&
      nextRow < BOARD_SIZE &&
      nextCol >= 0 &&
      nextCol < BOARD_SIZE
    ) {
      const nextIndex = nextRow * BOARD_SIZE + nextCol;
      const bit = ONE << BigInt(nextIndex);
      if ((theirs & bit) !== ZERO) {
        ray.push(nextIndex);
      } else {
        if (ray.length > 0 && (mine & bit) !== ZERO) flipped.push(...ray);
        break;
      }
      nextRow += rowStep;
      nextCol += colStep;
    }
  }

  return flipped;
}

export function isLegalMove(
  position: BoardPosition,
  index: number,
  player?: Player,
): boolean {
  return getFlips(position, index, player).length > 0;
}

export function getLegalMoveDetails(
  position: BoardPosition,
  player?: Player,
): LegalMove[] {
  const actualPlayer = inferredPlayer(position, player);
  const occupied = position.black | position.white;
  const moves: LegalMove[] = [];
  for (let index = 0; index < BOARD_CELLS; index += 1) {
    const square = ONE << BigInt(index);
    if ((occupied & square) !== ZERO) continue;
    const flipped = getFlips(position, index, actualPlayer);
    if (flipped.length === 0) continue;
    const { row, col } = indexToRowCol(index);
    moves.push({ index, row, col, flipped, notation: indexToNotation(index) });
  }
  return moves;
}

export function getLegalMoves(position: BoardPosition, player?: Player): number[] {
  return getLegalMoveDetails(position, player).map((move) => move.index);
}

export function hasLegalMove(position: BoardPosition, player?: Player): boolean {
  const actualPlayer = inferredPlayer(position, player);
  const occupied = position.black | position.white;
  for (let index = 0; index < BOARD_CELLS; index += 1) {
    if ((occupied & (ONE << BigInt(index))) === ZERO && getFlips(position, index, actualPlayer).length) {
      return true;
    }
  }
  return false;
}

function makeResult(
  position: Pick<BoardPosition, "black" | "white">,
  reason: GameResult["reason"],
): GameResult {
  const { black, white } = getScore(position);
  return {
    winner: black === white ? "draw" : black > white ? "black" : "white",
    black,
    white,
    margin: Math.abs(black - white),
    reason,
  };
}

function snapshot(state: GameState): GameSnapshot {
  return {
    black: state.black,
    white: state.white,
    turn: state.turn,
    consecutivePasses: state.consecutivePasses,
    status: state.status,
    result: state.result ? { ...state.result } : null,
  };
}

export function applyMove(state: GameState, index: number): GameState {
  if (state.status !== "playing") throw new Error("Cannot move after the game has finished");
  const player = state.turn;
  const flipped = getFlips(state, index, player);
  if (flipped.length === 0) {
    throw new Error(`${indexToNotation(index)} is not a legal move for ${player}`);
  }

  const before = snapshot(state);
  const moveBit = bitAt(index);
  let flipMask = ZERO;
  for (const square of flipped) flipMask |= bitAt(square);

  let black = state.black;
  let white = state.white;
  if (player === "black") {
    black |= moveBit | flipMask;
    white &= ~flipMask & FULL_BOARD_MASK;
  } else {
    white |= moveBit | flipMask;
    black &= ~flipMask & FULL_BOARD_MASK;
  }

  const move: Move = {
    index,
    ...indexToRowCol(index),
    player,
    flipped: [...flipped],
    notation: indexToNotation(index),
  };

  const other = opponent(player);
  let turn = other;
  let consecutivePasses = 0;
  let status: GameState["status"] = "playing";
  let result: GameResult | null = null;
  let autoPassed: Player | null = null;
  const nextPosition = { black, white };

  if ((black | white) === FULL_BOARD_MASK) {
    status = "finished";
    result = makeResult(nextPosition, "board-full");
  } else if (!hasLegalMove(nextPosition, other)) {
    autoPassed = other;
    consecutivePasses = 1;
    if (hasLegalMove(nextPosition, player)) {
      turn = player;
    } else {
      consecutivePasses = 2;
      status = "finished";
      result = makeResult(nextPosition, "no-moves");
    }
  }

  const entry: HistoryEntry = { kind: "move", player, move, before, autoPassed };
  return {
    black,
    white,
    turn,
    consecutivePasses,
    status,
    result,
    history: [...state.history, entry],
    gameId: state.gameId,
  };
}

/**
 * Explicitly passes a turn. Most UI flows do not need this because applyMove
 * resolves a forced pass automatically; this is useful for imported positions.
 */
export function passTurn(state: GameState): GameState {
  if (state.status !== "playing") throw new Error("Cannot pass after the game has finished");
  if (hasLegalMove(state, state.turn)) throw new Error(`${state.turn} has a legal move and cannot pass`);

  const before = snapshot(state);
  const player = state.turn;
  const other = opponent(player);
  const history: HistoryEntry[] = [
    ...state.history,
    { kind: "pass", player, move: null, before, autoPassed: null },
  ];

  if (!hasLegalMove(state, other)) {
    return {
      ...state,
      consecutivePasses: Math.max(2, state.consecutivePasses + 1),
      status: "finished",
      result: makeResult(state, (state.black | state.white) === FULL_BOARD_MASK ? "board-full" : "no-moves"),
      history,
    };
  }

  return {
    ...state,
    turn: other,
    consecutivePasses: state.consecutivePasses + 1,
    history,
  };
}

export function isGameOver(position: BoardPosition | GameState): boolean {
  if ("status" in position && position.status === "finished") return true;
  if ((position.black | position.white) === FULL_BOARD_MASK) return true;
  return !hasLegalMove(position, "black") && !hasLegalMove(position, "white");
}

export function getGameResult(position: BoardPosition): GameResult | null {
  if (!isGameOver(position)) return null;
  return makeResult(
    position,
    (position.black | position.white) === FULL_BOARD_MASK ? "board-full" : "no-moves",
  );
}

export function undoLastMove(state: GameState, steps = 1): GameState {
  if (!Number.isInteger(steps) || steps < 1) throw new RangeError("Undo steps must be a positive integer");
  if (state.history.length === 0) return state;
  const targetIndex = Math.max(0, state.history.length - steps);
  const firstUndone = state.history[targetIndex];
  if (!firstUndone) return state;
  return {
    ...firstUndone.before,
    history: state.history.slice(0, targetIndex),
    gameId: state.gameId,
  };
}

/** Undo at least one action and continue until it is the requested player's decision. */
export function undoToDecisionPoint(state: GameState, player: Player): GameState {
  if (state.history.length === 0) return state;
  let next = undoLastMove(state);
  while (next.history.length > 0 && next.turn !== player) next = undoLastMove(next);
  return next;
}

export function getMoveHistory(state: GameState): Move[] {
  return state.history.flatMap((entry) => (entry.move ? [{ ...entry.move, flipped: [...entry.move.flipped] }] : []));
}

function serializeSnapshot(value: GameSnapshot): SerializedSnapshot {
  return {
    black: value.black.toString(10),
    white: value.white.toString(10),
    turn: value.turn,
    consecutivePasses: value.consecutivePasses,
    status: value.status,
    result: value.result ? { ...value.result } : null,
  };
}

function deserializeSnapshot(value: SerializedSnapshot): GameSnapshot {
  const black = BigInt(value.black);
  const white = BigInt(value.white);
  validateBoards(black, white);
  return {
    black,
    white,
    turn: value.turn,
    consecutivePasses: value.consecutivePasses,
    status: value.status,
    result: value.result ? { ...value.result } : null,
  };
}

function validateBoards(black: bigint, white: bigint): void {
  if (black < ZERO || white < ZERO) throw new Error("Bitboards cannot be negative");
  if (((black | white) & ~FULL_BOARD_MASK) !== ZERO) throw new Error("Bitboard contains squares outside the board");
  if ((black & white) !== ZERO) throw new Error("Black and white bitboards overlap");
}

export function serializePosition(position: BoardPosition, player?: Player): SerializedPosition {
  return {
    black: position.black.toString(10),
    white: position.white.toString(10),
    turn: inferredPlayer(position, player),
  };
}

export function deserializePosition(position: SerializedPosition): Required<BoardPosition> {
  const black = BigInt(position.black);
  const white = BigInt(position.white);
  validateBoards(black, white);
  return { black, white, turn: position.turn };
}

export function serializeGameState(state: GameState): SerializedGameState {
  return {
    ...serializeSnapshot(state),
    gameId: state.gameId,
    history: state.history.map(
      (entry): SerializedHistoryEntry => ({
        kind: entry.kind,
        player: entry.player,
        move: entry.move ? { ...entry.move, flipped: [...entry.move.flipped] } : null,
        before: serializeSnapshot(entry.before),
        autoPassed: entry.autoPassed,
      }),
    ),
  };
}

export function deserializeGameState(value: SerializedGameState): GameState {
  const current = deserializeSnapshot(value);
  return {
    ...current,
    gameId: value.gameId,
    history: value.history.map((entry) => ({
      kind: entry.kind,
      player: entry.player,
      move: entry.move ? { ...entry.move, flipped: [...entry.move.flipped] } : null,
      before: deserializeSnapshot(entry.before),
      autoPassed: entry.autoPassed,
    })),
  };
}

/** Convenience constructor for tests, analysis tools, and replay imports. */
export function createGameStateFromRows(
  rows: readonly string[],
  turn: Player = "black",
  id = gameId(),
): GameState {
  if (rows.length !== BOARD_SIZE || rows.some((row) => row.length !== BOARD_SIZE)) {
    throw new Error("A board must contain exactly eight rows of eight characters");
  }
  let black = ZERO;
  let white = ZERO;
  rows.forEach((row, rowIndex) => {
    [...row].forEach((cell, colIndex) => {
      const bit = ONE << BigInt(rowIndex * BOARD_SIZE + colIndex);
      if (cell === "B" || cell === "b" || cell === "X" || cell === "x") black |= bit;
      else if (cell === "W" || cell === "w" || cell === "O" || cell === "o") white |= bit;
      else if (cell !== "." && cell !== "-") throw new Error(`Unknown board cell: ${cell}`);
    });
  });
  validateBoards(black, white);
  const base: GameState = {
    black,
    white,
    turn,
    consecutivePasses: 0,
    status: "playing",
    result: null,
    history: [],
    gameId: id,
  };
  const result = getGameResult(base);
  return result ? { ...base, status: "finished", result } : base;
}

export function positionToRows(position: Pick<BoardPosition, "black" | "white">): string[] {
  return Array.from({ length: BOARD_SIZE }, (_, row) =>
    Array.from({ length: BOARD_SIZE }, (_, col) => {
      const disc = getDiscAt(position, row * BOARD_SIZE + col);
      return disc === "black" ? "B" : disc === "white" ? "W" : ".";
    }).join(""),
  );
}
