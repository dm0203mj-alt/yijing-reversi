import type { Move, Player } from "../reversi/types";

export const ONLINE_PROTOCOL_VERSION = 1 as const;

export type OnlineQueueMode = "ranked" | "casual";
export type OnlineMatchMode = OnlineQueueMode | "friend";
export type OnlineMatchStatus =
  | "awaiting-confirmation"
  | "playing"
  | "finished"
  | "cancelled";

export type OnlineResultReason =
  | "board-full"
  | "no-moves"
  | "resign"
  | "timeout"
  | "disconnect-forfeit"
  | "cancelled";

export interface ModeStats {
  mode: OnlineQueueMode;
  wins: number;
  losses: number;
  draws: number;
  completedGames: number;
  /** Null is rendered as an em dash when no completed games exist. */
  winRate: number | null;
}

export interface OnlinePlayerProfile {
  userId: string;
  playerId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  emailRecoveryEnabled: boolean;
  elo: number;
  rank: "至初" | "入门" | "高手" | "大师" | "宗师";
  ranked: ModeStats;
  casual: ModeStats;
}

export interface OnlineParticipant {
  userId: string;
  playerId: string;
  displayName: string;
  avatarUrl: string | null;
  color: Player;
  connected: boolean;
  pingMs: number | null;
}

export interface OnlineGameResult {
  winner: Player | "draw" | null;
  black: number;
  white: number;
  reason: OnlineResultReason;
  winnerUserId: string | null;
}

export interface OnlineGameSnapshot {
  matchId: string;
  revision: number;
  mode: OnlineMatchMode;
  status: OnlineMatchStatus;
  blackMask: string;
  whiteMask: string;
  turn: Player;
  consecutivePasses: number;
  moveLog: Move[];
  score: { black: number; white: number; empty: number };
  players: { black: OnlineParticipant; white: OnlineParticipant };
  turnDurationMs: number;
  turnStartedAt: number | null;
  deadlineAt: number | null;
  serverNow: number;
  remainingMs: number | null;
  timeoutCounts: { black: number; white: number };
  disconnectDeadlines: { black: number | null; white: number | null };
  legalMoves: number[];
  result: OnlineGameResult | null;
}

export type ConnectionState =
  | "idle"
  | "ticketing"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "failed";

export type FriendPresenceStatus = "online" | "playing" | "offline";

export type FriendRoomTurnDurationMs = 15_000 | 30_000 | 60_000;

export interface FriendInviteProfile {
  playerId: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface RealtimeEnvelope<TType extends string, TPayload> {
  v: typeof ONLINE_PROTOCOL_VERSION;
  type: TType;
  sentAt: number;
  payload: TPayload;
}

export interface CommandEnvelope<TType extends string, TPayload>
  extends RealtimeEnvelope<TType, TPayload> {
  commandId: string;
}

export interface EventEnvelope<TType extends string, TPayload>
  extends RealtimeEnvelope<TType, TPayload> {
  eventId: string;
}

export type SubmitMoveCommand = CommandEnvelope<
  "move.submit",
  {
    matchId: string;
    expectedRevision: number;
    index: number;
  }
>;

export type ResumeCommand = CommandEnvelope<
  "match.resume",
  {
    matchId: string;
    lastSeenRevision: number;
  }
>;

export type ClientCommand =
  | SubmitMoveCommand
  | ResumeCommand
  | CommandEnvelope<"match.confirm", { matchId: string }>
  | CommandEnvelope<"match.resign", { matchId: string; expectedRevision: number }>
  | CommandEnvelope<"queue.join", { mode: OnlineQueueMode; elo: number }>
  | CommandEnvelope<"queue.leave", Record<string, never>>
  | CommandEnvelope<
      "friend.invite",
      {
        playerId: string;
        roomCode: string;
        turnDurationMs: FriendRoomTurnDurationMs;
      }
    >
  | CommandEnvelope<"friend.invite.decline", { inviteId: string }>
  | CommandEnvelope<"presence.query", { playerIds: string[] }>
  | CommandEnvelope<"chat.send", { matchId: string; text: string }>
  | CommandEnvelope<"emote.send", { matchId: string; emote: string }>
  | CommandEnvelope<"ping", { clientNow: number }>;

export interface RatingChange {
  matchId: string;
  before: number;
  after: number;
  delta: number;
}

export type ServerEvent =
  | EventEnvelope<"connection.ready", { userId: string; purpose: RealtimePurpose }>
  | EventEnvelope<"queue.status", { mode: OnlineQueueMode; queuedAt: number; searchRange: number }>
  | EventEnvelope<"match.found", { matchId: string; confirmBy: number; color: Player }>
  | EventEnvelope<"match.snapshot", OnlineGameSnapshot>
  | EventEnvelope<
      "friend.invite.received",
      {
        inviteId: string;
        roomCode: string;
        turnDurationMs: FriendRoomTurnDurationMs;
        from: FriendInviteProfile;
      }
    >
  | EventEnvelope<"friend.invite.declined", { inviteId: string; byPlayerId: string }>
  | EventEnvelope<
      "presence.snapshot",
      { players: Array<{ playerId: string; status: FriendPresenceStatus }> }
    >
  | EventEnvelope<"command.ack", { commandId: string; revision: number }>
  | EventEnvelope<"command.reject", { commandId: string; code: string; snapshot?: OnlineGameSnapshot }>
  | EventEnvelope<"chat.message", { id: string; userId: string; text: string; createdAt: number }>
  | EventEnvelope<"emote.message", { id: string; userId: string; emote: string; createdAt: number }>
  | EventEnvelope<"pong", { clientNow: number; serverNow: number }>
  | EventEnvelope<"rating.changed", RatingChange>
  | EventEnvelope<"error", { code: string; message: string; requestId?: string }>;

export type RealtimePurpose = "lobby" | "queue" | "game";

export interface RealtimeTicketClaims {
  v: typeof ONLINE_PROTOCOL_VERSION;
  userId: string;
  sessionId: string;
  purpose: RealtimePurpose;
  target: string;
  matchId?: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}
