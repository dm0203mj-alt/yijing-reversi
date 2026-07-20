/** Shared, UI-independent types for the Reversi game and search worker. */

export const BOARD_SIZE = 8;
export const BOARD_CELLS = BOARD_SIZE * BOARD_SIZE;

export type Player = "black" | "white";
export type GameMode = "ai" | "local";
export type Difficulty = "easy" | "advanced" | "master";
export type TimerMode = "casual" | "challenge";
export type GameStatus = "playing" | "finished";

export interface Move {
  /** Zero-based row-major square, A1 = 0 and H8 = 63. */
  index: number;
  row: number;
  col: number;
  player: Player;
  /** Zero-based squares flipped by this move. */
  flipped: number[];
  /** Human-readable coordinate, e.g. D3. */
  notation: string;
}

export interface GameResult {
  winner: Player | "draw";
  black: number;
  white: number;
  margin: number;
  reason: "board-full" | "no-moves";
}

export interface GameSnapshot {
  black: bigint;
  white: bigint;
  turn: Player;
  consecutivePasses: number;
  status: GameStatus;
  result: GameResult | null;
}

export interface HistoryEntry {
  kind: "move" | "pass";
  player: Player;
  move: Move | null;
  /** Snapshot immediately before this history action. */
  before: GameSnapshot;
  /** A forced pass caused by a move, if any. */
  autoPassed: Player | null;
}

export interface GameState extends GameSnapshot {
  history: HistoryEntry[];
  /** Changes when a new game is created so stale worker replies are harmless. */
  gameId: string;
}

export interface Score {
  black: number;
  white: number;
  empty: number;
}

export interface SerializedSnapshot {
  black: string;
  white: string;
  turn: Player;
  consecutivePasses: number;
  status: GameStatus;
  result: GameResult | null;
}

export interface SerializedHistoryEntry {
  kind: "move" | "pass";
  player: Player;
  move: Move | null;
  before: SerializedSnapshot;
  autoPassed: Player | null;
}

export interface SerializedGameState extends SerializedSnapshot {
  history: SerializedHistoryEntry[];
  gameId: string;
}

/** Minimal wire representation; BigInt values never cross postMessage directly. */
export interface SerializedPosition {
  black: string;
  white: string;
  turn: Player;
}

export interface EvaluationBreakdown {
  cornerControl: number;
  stableEdges: number;
  mobility: number;
  /** Raw reduction in the opponent's legal moves caused by the candidate move. */
  opponentMobilityChange: number;
  potentialMobility: number;
  frontier: number;
  danger: number;
  positional: number;
  discDifference: number;
  parity: number;
  total: number;
}

export type HintReasonCode =
  | "corner"
  | "stable-edge"
  | "mobility"
  | "avoid-danger"
  | "positional"
  | "endgame";

export interface AIResult {
  move: number | null;
  score: number;
  depth: number;
  nodes: number;
  exact: boolean;
  timedOut: boolean;
  flipped: number[];
  breakdown: EvaluationBreakdown;
  reasonCode: HintReasonCode;
  reason: string;
}

export type WorkerRequest =
  | {
      type: "search";
      gameId: string;
      requestId: string;
      position: SerializedPosition;
      difficulty: Difficulty;
      purpose?: "move" | "hint";
      /** Relative search budget. The worker clamps it to a safe range. */
      timeBudgetMs?: number;
    }
  | {
      type: "cancel";
      gameId: string;
      /** Omit to cancel every active request for the game. */
      requestId?: string;
    };

export type WorkerResponse =
  | {
      type: "result";
      gameId: string;
      requestId: string;
      result: AIResult;
    }
  | {
      type: "cancelled";
      gameId: string;
      requestId: string;
    }
  | {
      type: "error";
      gameId: string;
      requestId: string;
      message: string;
    };
