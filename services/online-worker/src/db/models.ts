export type GameMode = "ranked" | "casual" | "friend";
export type StatsMode = Exclude<GameMode, "friend">;

export interface ModeStatsView {
  mode: StatsMode;
  rating: number;
  peakRating: number;
  wins: number;
  losses: number;
  draws: number;
  completedGames: number;
  winRate: number | null;
}

export interface ProfileView {
  userId: string;
  playerId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  bio: string | null;
  emailRecoveryEnabled: boolean;
  ranked: ModeStatsView;
  casual: ModeStatsView;
  createdAt: number;
  updatedAt: number;
}

export interface PublicPlayerView {
  playerId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  rating: number;
}

export interface FriendRequestView {
  id: string;
  direction: "incoming" | "outgoing";
  status: "pending" | "accepted" | "declined" | "cancelled";
  player: PublicPlayerView;
  createdAt: number;
  updatedAt: number;
}

export interface FriendshipView {
  id: string;
  player: PublicPlayerView;
  createdAt: number;
}

export interface BlockView {
  id: string;
  player: Pick<PublicPlayerView, "playerId" | "username" | "displayName" | "avatarUrl">;
  createdAt: number;
}

export interface MatchView {
  id: string;
  mode: GameMode;
  roomCode: string | null;
  turnDurationMs: 15000 | 30000 | 60000;
  status: "waiting" | "active" | "completed" | "aborted";
  result: "black_win" | "white_win" | "draw" | "aborted" | null;
  color: "black" | "white";
  opponent: PublicPlayerView;
  blackScore: number | null;
  whiteScore: number | null;
  moveCount: number;
  moveLog: unknown[];
  finalPosition: string | null;
  terminationReason: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface ReportView {
  id: string;
  targetType: "user" | "match" | "chat_message";
  targetId: string;
  reason: "abuse" | "cheating" | "spam" | "inappropriate_name" | "other";
  details: string | null;
  status: "open" | "reviewing" | "resolved" | "dismissed";
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export interface BootstrapInput {
  username?: string;
  displayName?: string;
  avatarUrl?: string | null;
  emailRecoveryEnabled?: boolean;
}

export interface ProfilePatch {
  displayName?: string;
  bio?: string | null;
}

export interface CreateReportInput {
  targetType: "user" | "match" | "chat_message";
  targetId: string;
  reportedPlayerId?: string;
  contextMatchId?: string;
  reason: "abuse" | "cheating" | "spam" | "inappropriate_name" | "other";
  details?: string;
}
