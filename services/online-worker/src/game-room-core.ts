import {
  applyMove,
  createInitialGameState,
  deserializeGameState,
  getLegalMoves,
  getScore,
  opponent,
  passTurn,
  serializeGameState,
} from "../../../lib/reversi/engine";
import type {
  ClientCommand,
  OnlineGameResult,
  OnlineGameSnapshot,
  OnlineMatchMode,
  OnlineParticipant,
} from "../../../lib/online/types";
import type { Move, Player, SerializedGameState } from "../../../lib/reversi/types";

export const CONFIRMATION_WINDOW_MS = 10_000;
export const MAX_PROCESSED_COMMANDS = 128;

export interface RoomPlayerInput {
  userId: string;
  playerId: string;
  displayName: string;
  avatarUrl: string | null;
  color: Player;
}

export interface CreateGameRoomInput {
  matchId: string;
  mode: OnlineMatchMode;
  players: readonly [RoomPlayerInput, RoomPlayerInput];
  createdAt?: number;
  confirmBy?: number;
  turnDurationMs?: number;
}

export type RoomParticipantState = OnlineParticipant;

export interface ProcessedRoomCommand {
  userId: string;
  type: "match.confirm" | "move.submit" | "match.resign";
  response: {
    kind: "ack" | "reject";
    revision: number;
    code?: string;
  };
}

export interface GameRoomState {
  schemaVersion: 1;
  matchId: string;
  mode: OnlineMatchMode;
  status: "awaiting-confirmation" | "playing" | "finished" | "cancelled";
  revision: number;
  game: SerializedGameState;
  moveLog: Move[];
  players: { black: RoomParticipantState; white: RoomParticipantState };
  confirmations: { black: boolean; white: boolean };
  createdAt: number;
  confirmBy: number;
  turnDurationMs: number;
  turnStartedAt: number | null;
  deadlineAt: number | null;
  timeoutCounts: { black: number; white: number };
  disconnectDeadlines: { black: number | null; white: number | null };
  processedCommands: Record<string, ProcessedRoomCommand>;
  processedCommandOrder: string[];
  result: OnlineGameResult | null;
  finishedAt: number | null;
  settlementStatus: "none" | "pending" | "completed";
  updatedAt: number;
}

export interface RoomSettlement {
  matchId: string;
  mode: OnlineMatchMode;
  revision: number;
  status: "finished" | "cancelled";
  players: { blackUserId: string; whiteUserId: string };
  confirmations: { black: boolean; white: boolean };
  blackMask: string;
  whiteMask: string;
  turn: Player;
  moveLog: Move[];
  result: OnlineGameResult;
  finishedAt: number;
}

export type GameRoomCommand = Extract<
  ClientCommand,
  { type: "match.confirm" | "match.resume" | "match.resign" | "move.submit" }
>;

export type RoomCommandResponse =
  | { kind: "ack"; commandId: string; revision: number }
  | {
      kind: "reject";
      commandId: string;
      revision: number;
      code: string;
      snapshot?: OnlineGameSnapshot;
    }
  | { kind: "snapshot"; commandId: string; snapshot: OnlineGameSnapshot };

export interface RoomTransition {
  state: GameRoomState;
  changed: boolean;
  broadcastSnapshot: boolean;
  response?: RoomCommandResponse;
  settlement?: RoomSettlement;
  cause?: "confirmation-expired" | "turn-timeout" | "disconnect-forfeit";
}

function cloneState(state: GameRoomState): GameRoomState {
  return structuredClone(state);
}

function colorForUser(state: GameRoomState, userId: string): Player | null {
  if (state.players.black.userId === userId) return "black";
  if (state.players.white.userId === userId) return "white";
  return null;
}

function fixedTurnDuration(mode: OnlineMatchMode, requested?: number): number {
  const expected = mode === "ranked" ? 15_000 : mode === "casual" ? 30_000 : requested ?? 30_000;
  if (mode === "friend" && ![15_000, 30_000, 60_000].includes(expected)) {
    throw new Error("Friend room turn duration must be 15, 30, or 60 seconds.");
  }
  if (mode !== "friend" && requested !== undefined && requested !== expected) {
    throw new Error(`${mode} turn duration is fixed at ${expected}ms.`);
  }
  return expected;
}

export function disconnectGraceMs(mode: OnlineMatchMode): number {
  return mode === "ranked" ? 20_000 : mode === "casual" ? 45_000 : 90_000;
}

export function createGameRoomState(input: CreateGameRoomInput, now = Date.now()): GameRoomState {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,95}$/.test(input.matchId)) {
    throw new Error("matchId has an invalid format.");
  }
  if (input.players[0].userId === input.players[1].userId) {
    throw new Error("A game room requires two distinct users.");
  }
  const black = input.players.find((player) => player.color === "black");
  const white = input.players.find((player) => player.color === "white");
  if (!black || !white || black === white) {
    throw new Error("A game room requires exactly one black and one white player.");
  }

  const createdAt = input.createdAt ?? now;
  const confirmBy = input.confirmBy ?? createdAt + CONFIRMATION_WINDOW_MS;
  if (!Number.isSafeInteger(confirmBy) || confirmBy <= createdAt) {
    throw new Error("confirmBy must be later than createdAt.");
  }

  const participant = (player: RoomPlayerInput): RoomParticipantState => ({
    ...player,
    connected: false,
    pingMs: null,
  });

  return {
    schemaVersion: 1,
    matchId: input.matchId,
    mode: input.mode,
    status: "awaiting-confirmation",
    revision: 0,
    game: serializeGameState(createInitialGameState(input.matchId)),
    moveLog: [],
    players: { black: participant(black), white: participant(white) },
    confirmations: { black: false, white: false },
    createdAt,
    confirmBy,
    turnDurationMs: fixedTurnDuration(input.mode, input.turnDurationMs),
    turnStartedAt: null,
    deadlineAt: null,
    timeoutCounts: { black: 0, white: 0 },
    disconnectDeadlines: { black: null, white: null },
    processedCommands: {},
    processedCommandOrder: [],
    result: null,
    finishedAt: null,
    settlementStatus: "none",
    updatedAt: createdAt,
  };
}

function onlineResultFromBoard(
  state: GameRoomState,
  winner: Player | "draw" | null,
  reason: OnlineGameResult["reason"],
): OnlineGameResult {
  const game = deserializeGameState(state.game);
  const score = getScore(game);
  return {
    winner,
    black: score.black,
    white: score.white,
    reason,
    winnerUserId:
      winner === "black"
        ? state.players.black.userId
        : winner === "white"
          ? state.players.white.userId
          : null,
  };
}

function terminalSettlement(state: GameRoomState, finishedAt: number): RoomSettlement | undefined {
  if ((state.status !== "finished" && state.status !== "cancelled") || !state.result) {
    return undefined;
  }
  return {
    matchId: state.matchId,
    mode: state.mode,
    revision: state.revision,
    status: state.status,
    players: {
      blackUserId: state.players.black.userId,
      whiteUserId: state.players.white.userId,
    },
    confirmations: { ...state.confirmations },
    blackMask: state.game.black,
    whiteMask: state.game.white,
    turn: state.game.turn,
    moveLog: structuredClone(state.moveLog),
    result: structuredClone(state.result),
    finishedAt: state.finishedAt ?? finishedAt,
  };
}

function finish(
  state: GameRoomState,
  result: OnlineGameResult,
  now: number,
  status: "finished" | "cancelled" = "finished",
): RoomSettlement {
  state.status = status;
  state.result = result;
  state.turnStartedAt = null;
  state.deadlineAt = null;
  state.disconnectDeadlines = { black: null, white: null };
  state.settlementStatus = "pending";
  state.finishedAt = now;
  state.updatedAt = now;
  return terminalSettlement(state, now)!;
}

function updateGame(state: GameRoomState, game: ReturnType<typeof deserializeGameState>): void {
  state.game = serializeGameState(game);
  const latest = game.history.at(-1)?.move;
  if (latest) state.moveLog.push(structuredClone(latest));
}

function resetTurnClock(state: GameRoomState, now: number): void {
  if (state.status !== "playing") {
    state.turnStartedAt = null;
    state.deadlineAt = null;
    return;
  }
  state.turnStartedAt = now;
  state.deadlineAt = now + state.turnDurationMs;
}

function rememberCommand(
  state: GameRoomState,
  commandId: string,
  command: ProcessedRoomCommand,
): void {
  if (!state.processedCommands[commandId]) state.processedCommandOrder.push(commandId);
  state.processedCommands[commandId] = command;
  while (state.processedCommandOrder.length > MAX_PROCESSED_COMMANDS) {
    const oldest = state.processedCommandOrder.shift();
    if (oldest) delete state.processedCommands[oldest];
  }
}

function reject(
  source: GameRoomState,
  command: GameRoomCommand,
  userId: string,
  code: string,
  now: number,
  includeSnapshot = false,
  shouldRemember = true,
): RoomTransition {
  const state = command.type === "match.resume" || !shouldRemember ? source : cloneState(source);
  const response: RoomCommandResponse = {
    kind: "reject",
    commandId: command.commandId,
    revision: state.revision,
    code,
    ...(includeSnapshot ? { snapshot: createOnlineGameSnapshot(state, now) } : {}),
  };
  if (command.type !== "match.resume" && shouldRemember) {
    rememberCommand(state, command.commandId, {
      userId,
      type: command.type,
      response: { kind: "reject", revision: state.revision, code },
    });
  }
  return { state, changed: false, broadcastSnapshot: false, response };
}

function acknowledge(
  state: GameRoomState,
  command: Exclude<GameRoomCommand, { type: "match.resume" }>,
  userId: string,
  changed: boolean,
): RoomTransition {
  const response: RoomCommandResponse = {
    kind: "ack",
    commandId: command.commandId,
    revision: state.revision,
  };
  rememberCommand(state, command.commandId, {
    userId,
    type: command.type,
    response: { kind: "ack", revision: state.revision },
  });
  return { state, changed, broadcastSnapshot: changed, response };
}

export function createOnlineGameSnapshot(state: GameRoomState, now = Date.now()): OnlineGameSnapshot {
  const game = deserializeGameState(state.game);
  const remainingMs =
    state.status === "playing" && state.deadlineAt !== null
      ? Math.max(0, state.deadlineAt - now)
      : null;
  return {
    matchId: state.matchId,
    revision: state.revision,
    mode: state.mode,
    status: state.status,
    blackMask: state.game.black,
    whiteMask: state.game.white,
    turn: game.turn,
    consecutivePasses: game.consecutivePasses,
    moveLog: structuredClone(state.moveLog),
    score: getScore(game),
    players: structuredClone(state.players),
    turnDurationMs: state.turnDurationMs,
    turnStartedAt: state.turnStartedAt,
    deadlineAt: state.deadlineAt,
    serverNow: now,
    remainingMs,
    timeoutCounts: { ...state.timeoutCounts },
    disconnectDeadlines: { ...state.disconnectDeadlines },
    legalMoves: state.status === "playing" ? getLegalMoves(game, game.turn) : [],
    result: state.result ? structuredClone(state.result) : null,
  };
}

export function nextGameRoomAlarm(state: GameRoomState): number | null {
  if (state.status === "awaiting-confirmation") return state.confirmBy;
  if (state.status !== "playing") return null;
  const candidates = [
    state.deadlineAt,
    state.disconnectDeadlines.black,
    state.disconnectDeadlines.white,
  ].filter((value): value is number => value !== null);
  return candidates.length ? Math.min(...candidates) : null;
}

export function setRoomPlayerConnection(
  source: GameRoomState,
  userId: string,
  connected: boolean,
  now = Date.now(),
): RoomTransition {
  const state = cloneState(source);
  const color = colorForUser(state, userId);
  if (!color) return { state: source, changed: false, broadcastSnapshot: false };

  const player = state.players[color];
  const previousDeadline = state.disconnectDeadlines[color];
  if (connected) {
    player.connected = true;
    state.disconnectDeadlines[color] = null;
  } else {
    player.connected = false;
    state.disconnectDeadlines[color] =
      state.status === "playing" ? now + disconnectGraceMs(state.mode) : null;
  }

  if (player.connected === source.players[color].connected && previousDeadline === state.disconnectDeadlines[color]) {
    return { state: source, changed: false, broadcastSnapshot: false };
  }
  state.revision += 1;
  state.updatedAt = now;
  return { state, changed: true, broadcastSnapshot: true };
}

export function advanceGameRoomClock(
  source: GameRoomState,
  now = Date.now(),
  random: () => number = Math.random,
): RoomTransition {
  if (source.status === "awaiting-confirmation" && now >= source.confirmBy) {
    const state = cloneState(source);
    state.revision += 1;
    const settlement = finish(
      state,
      onlineResultFromBoard(state, null, "cancelled"),
      now,
      "cancelled",
    );
    return {
      state,
      changed: true,
      broadcastSnapshot: true,
      settlement,
      cause: "confirmation-expired",
    };
  }
  if (source.status !== "playing") {
    return { state: source, changed: false, broadcastSnapshot: false };
  }

  const disconnected = (["black", "white"] as const)
    .map((color) => ({ color, deadline: source.disconnectDeadlines[color] }))
    .filter((entry): entry is { color: Player; deadline: number } => entry.deadline !== null)
    .sort((left, right) => left.deadline - right.deadline);
  const forfeiting = disconnected.find((entry) => entry.deadline <= now);
  if (forfeiting) {
    const state = cloneState(source);
    const winner = opponent(forfeiting.color);
    state.revision += 1;
    const settlement = finish(
      state,
      onlineResultFromBoard(state, winner, "disconnect-forfeit"),
      now,
    );
    return {
      state,
      changed: true,
      broadcastSnapshot: true,
      settlement,
      cause: "disconnect-forfeit",
    };
  }

  if (source.deadlineAt === null || now < source.deadlineAt) {
    return { state: source, changed: false, broadcastSnapshot: false };
  }

  const state = cloneState(source);
  const game = deserializeGameState(state.game);
  const timedOutColor = game.turn;
  const legalMoves = getLegalMoves(game, timedOutColor);

  if (legalMoves.length === 0) {
    const passed = passTurn(game);
    state.revision += 1;
    updateGame(state, passed);
    if (passed.status === "finished" && passed.result) {
      const settlement = finish(
        state,
        onlineResultFromBoard(state, passed.result.winner, passed.result.reason),
        now,
      );
      return {
        state,
        changed: true,
        broadcastSnapshot: true,
        settlement,
        cause: "turn-timeout",
      };
    }
    resetTurnClock(state, now);
    state.updatedAt = now;
    return {
      state,
      changed: true,
      broadcastSnapshot: true,
      cause: "turn-timeout",
    };
  }

  state.timeoutCounts[timedOutColor] += 1;
  state.revision += 1;
  if (state.timeoutCounts[timedOutColor] >= 3) {
    const settlement = finish(
      state,
      onlineResultFromBoard(state, opponent(timedOutColor), "timeout"),
      now,
    );
    return {
      state,
      changed: true,
      broadcastSnapshot: true,
      settlement,
      cause: "turn-timeout",
    };
  }

  const boundedRandom = Math.min(Math.max(random(), 0), 0.999999999999);
  const moveIndex = legalMoves[Math.floor(boundedRandom * legalMoves.length)]!;
  const moved = applyMove(game, moveIndex);
  updateGame(state, moved);
  if (moved.status === "finished" && moved.result) {
    const settlement = finish(
      state,
      onlineResultFromBoard(state, moved.result.winner, moved.result.reason),
      now,
    );
    return {
      state,
      changed: true,
      broadcastSnapshot: true,
      settlement,
      cause: "turn-timeout",
    };
  }
  resetTurnClock(state, now);
  state.updatedAt = now;
  return {
    state,
    changed: true,
    broadcastSnapshot: true,
    cause: "turn-timeout",
  };
}

function mergeClockTransition(
  clock: RoomTransition,
  result: RoomTransition,
): RoomTransition {
  return {
    ...result,
    changed: clock.changed || result.changed,
    broadcastSnapshot: clock.broadcastSnapshot || result.broadcastSnapshot,
    settlement: result.settlement ?? clock.settlement,
    cause: result.cause ?? clock.cause,
  };
}

export function handleGameRoomCommand(
  source: GameRoomState,
  userId: string,
  command: GameRoomCommand,
  now = Date.now(),
  random: () => number = Math.random,
): RoomTransition {
  const clock = advanceGameRoomClock(source, now, random);
  let state = clock.state;

  if (command.payload.matchId !== state.matchId) {
    return mergeClockTransition(clock, reject(state, command, userId, "match_mismatch", now, false, false));
  }
  const color = colorForUser(state, userId);
  if (!color) {
    return mergeClockTransition(clock, reject(state, command, userId, "not_a_participant", now, false, false));
  }

  if (command.type !== "match.resume") {
    const processed = state.processedCommands[command.commandId];
    if (processed) {
      if (processed.userId !== userId || processed.type !== command.type) {
        return mergeClockTransition(
          clock,
          reject(state, command, userId, "command_id_conflict", now, false, false),
        );
      }
      const response: RoomCommandResponse =
        processed.response.kind === "ack"
          ? {
              kind: "ack",
              commandId: command.commandId,
              revision: processed.response.revision,
            }
          : {
              kind: "reject",
              commandId: command.commandId,
              revision: processed.response.revision,
              code: processed.response.code ?? "command_rejected",
              snapshot: createOnlineGameSnapshot(state, now),
            };
      return {
        ...clock,
        state,
        response,
      };
    }
  }

  if (command.type === "match.resume") {
    return {
      ...clock,
      state,
      response: {
        kind: "snapshot",
        commandId: command.commandId,
        snapshot: createOnlineGameSnapshot(state, now),
      },
    };
  }

  if (state.status === "cancelled" || state.status === "finished") {
    return mergeClockTransition(clock, reject(state, command, userId, "match_not_playing", now, true));
  }

  state = cloneState(state);

  if (command.type === "match.confirm") {
    if (state.status !== "awaiting-confirmation") {
      return mergeClockTransition(clock, reject(state, command, userId, "confirmation_closed", now));
    }
    const changed = !state.confirmations[color];
    if (changed) {
      state.confirmations[color] = true;
      state.revision += 1;
      state.updatedAt = now;
      if (state.confirmations.black && state.confirmations.white) {
        state.status = "playing";
        resetTurnClock(state, now);
      }
    }
    return mergeClockTransition(clock, acknowledge(state, command, userId, changed));
  }

  if (state.status !== "playing") {
    return mergeClockTransition(clock, reject(state, command, userId, "match_not_playing", now, true));
  }

  if (command.payload.expectedRevision !== state.revision) {
    const code = command.payload.expectedRevision < state.revision ? "stale_revision" : "future_revision";
    return mergeClockTransition(clock, reject(state, command, userId, code, now, true));
  }

  if (command.type === "match.resign") {
    state.revision += 1;
    const settlement = finish(
      state,
      onlineResultFromBoard(state, opponent(color), "resign"),
      now,
    );
    const result = acknowledge(state, command, userId, true);
    result.settlement = settlement;
    return mergeClockTransition(clock, result);
  }

  const game = deserializeGameState(state.game);
  if (game.turn !== color) {
    return mergeClockTransition(clock, reject(state, command, userId, "not_your_turn", now));
  }

  let moved: ReturnType<typeof applyMove>;
  try {
    moved = applyMove(game, command.payload.index);
  } catch {
    return mergeClockTransition(clock, reject(state, command, userId, "illegal_move", now));
  }
  state.revision += 1;
  updateGame(state, moved);
  state.updatedAt = now;
  let settlement: RoomSettlement | undefined;
  if (moved.status === "finished" && moved.result) {
    settlement = finish(
      state,
      onlineResultFromBoard(state, moved.result.winner, moved.result.reason),
      now,
    );
  } else {
    resetTurnClock(state, now);
  }
  const result = acknowledge(state, command, userId, true);
  result.settlement = settlement;
  return mergeClockTransition(clock, result);
}

export function markRoomSettlementCompleted(
  source: GameRoomState,
  now = Date.now(),
): GameRoomState {
  if (source.settlementStatus !== "pending") return source;
  const state = cloneState(source);
  state.settlementStatus = "completed";
  state.updatedAt = now;
  return state;
}

export function pendingRoomSettlement(
  state: GameRoomState,
  now = Date.now(),
): RoomSettlement | undefined {
  return state.settlementStatus === "pending" ? terminalSettlement(state, now) : undefined;
}
