import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

export const gameModes = ["ranked", "casual", "friend"] as const;
export const statsModes = ["ranked", "casual"] as const;
export const profileStatuses = ["active", "suspended", "deleted"] as const;
export const friendRequestStatuses = ["pending", "accepted", "declined", "cancelled"] as const;
export const matchStatuses = ["waiting", "active", "completed", "aborted"] as const;
export const matchResults = ["black_win", "white_win", "draw", "aborted"] as const;
export const reportStatuses = ["open", "reviewing", "resolved", "dismissed"] as const;

const nowMs = sql`(unixepoch() * 1000)`;

export const profiles = sqliteTable(
  "profiles",
  {
    userId: text("user_id").primaryKey().notNull(),
    playerId: text("player_id").notNull(),
    handle: text("handle").notNull(),
    handleKey: text("handle_key").notNull(),
    displayName: text("display_name").notNull(),
    avatarUrl: text("avatar_url"),
    bio: text("bio"),
    emailRecoveryEnabled: integer("email_recovery_enabled", { mode: "boolean" })
      .notNull()
      .default(false),
    status: text("status", { enum: profileStatuses }).notNull().default("active"),
    createdAt: integer("created_at").notNull().default(nowMs),
    updatedAt: integer("updated_at").notNull().default(nowMs),
    lastSeenAt: integer("last_seen_at"),
  },
  (table) => [
    check("profiles_user_id_shape", sql`length(trim(${table.userId})) BETWEEN 3 AND 255`),
    check(
      "profiles_player_id_format",
      sql`length(${table.playerId}) = 8
        AND ${table.playerId} = upper(trim(${table.playerId}))
        AND ${table.playerId} NOT GLOB '*[^A-Z0-9]*'`,
    ),
    check(
      "profiles_handle_shape",
      sql`${table.handle} = trim(${table.handle}) AND length(${table.handle}) BETWEEN 2 AND 32`,
    ),
    check(
      "profiles_handle_key_normalized",
      sql`${table.handleKey} = lower(trim(${table.handleKey}))
        AND length(${table.handleKey}) BETWEEN 2 AND 32`,
    ),
    check(
      "profiles_display_name_shape",
      sql`${table.displayName} = trim(${table.displayName})
        AND length(${table.displayName}) BETWEEN 1 AND 48`,
    ),
    check(
      "profiles_avatar_clerk_host",
      sql`${table.avatarUrl} IS NULL
        OR ${table.avatarUrl} LIKE 'https://img.clerk.com/%'
        OR ${table.avatarUrl} LIKE 'https://images.clerk.dev/%'`,
    ),
    check("profiles_bio_shape", sql`${table.bio} IS NULL OR length(${table.bio}) <= 160`),
    check(
      "profiles_email_recovery_boolean",
      sql`${table.emailRecoveryEnabled} IN (0, 1)`,
    ),
    check(
      "profiles_status_value",
      sql`${table.status} IN ('active', 'suspended', 'deleted')`,
    ),
    check(
      "profiles_timestamps_order",
      sql`${table.updatedAt} >= ${table.createdAt}
        AND (${table.lastSeenAt} IS NULL OR ${table.lastSeenAt} >= ${table.createdAt})`,
    ),
    unique("profiles_player_id_unique").on(table.playerId),
    unique("profiles_handle_key_unique").on(table.handleKey),
    index("profiles_status_last_seen_idx").on(table.status, table.lastSeenAt),
  ],
);

export const friendRequests = sqliteTable(
  "friend_requests",
  {
    id: text("id").primaryKey().notNull(),
    userLowId: text("user_low_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    userHighId: text("user_high_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    requestedByUserId: text("requested_by_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    status: text("status", { enum: friendRequestStatuses }).notNull().default("pending"),
    createdAt: integer("created_at").notNull().default(nowMs),
    updatedAt: integer("updated_at").notNull().default(nowMs),
    respondedAt: integer("responded_at"),
  },
  (table) => [
    check("friend_requests_sorted_pair", sql`${table.userLowId} < ${table.userHighId}`),
    check(
      "friend_requests_requester_is_member",
      sql`${table.requestedByUserId} IN (${table.userLowId}, ${table.userHighId})`,
    ),
    check(
      "friend_requests_status_value",
      sql`${table.status} IN ('pending', 'accepted', 'declined', 'cancelled')`,
    ),
    check(
      "friend_requests_response_state",
      sql`(${table.status} = 'pending' AND ${table.respondedAt} IS NULL)
        OR (${table.status} <> 'pending' AND ${table.respondedAt} IS NOT NULL)`,
    ),
    check(
      "friend_requests_timestamps_order",
      sql`${table.updatedAt} >= ${table.createdAt}
        AND (${table.respondedAt} IS NULL OR ${table.respondedAt} >= ${table.createdAt})`,
    ),
    unique("friend_requests_pair_unique").on(table.userLowId, table.userHighId),
    index("friend_requests_low_status_idx").on(table.userLowId, table.status, table.updatedAt),
    index("friend_requests_high_status_idx").on(table.userHighId, table.status, table.updatedAt),
  ],
);

export const friendships = sqliteTable(
  "friendships",
  {
    id: text("id").primaryKey().notNull(),
    userLowId: text("user_low_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    userHighId: text("user_high_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    createdFromRequestId: text("created_from_request_id")
      .unique()
      .references(() => friendRequests.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull().default(nowMs),
  },
  (table) => [
    check("friendships_sorted_pair", sql`${table.userLowId} < ${table.userHighId}`),
    unique("friendships_pair_unique").on(table.userLowId, table.userHighId),
    index("friendships_low_created_idx").on(table.userLowId, table.createdAt),
    index("friendships_high_created_idx").on(table.userHighId, table.createdAt),
  ],
);

export const blocks = sqliteTable(
  "blocks",
  {
    id: text("id").primaryKey().notNull(),
    blockerUserId: text("blocker_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    blockedUserId: text("blocked_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull().default(nowMs),
  },
  (table) => [
    check("blocks_distinct_users", sql`${table.blockerUserId} <> ${table.blockedUserId}`),
    unique("blocks_direction_unique").on(table.blockerUserId, table.blockedUserId),
    index("blocks_blocked_user_idx").on(table.blockedUserId, table.createdAt),
  ],
);

export const playerModeStats = sqliteTable(
  "player_mode_stats",
  {
    userId: text("user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "cascade" }),
    mode: text("mode", { enum: statsModes }).notNull(),
    rating: integer("rating").notNull().default(1200),
    peakRating: integer("peak_rating").notNull().default(1200),
    gamesPlayed: integer("games_played").notNull().default(0),
    wins: integer("wins").notNull().default(0),
    losses: integer("losses").notNull().default(0),
    draws: integer("draws").notNull().default(0),
    currentStreak: integer("current_streak").notNull().default(0),
    bestWinStreak: integer("best_win_streak").notNull().default(0),
    updatedAt: integer("updated_at").notNull().default(nowMs),
  },
  (table) => [
    primaryKey({
      name: "player_mode_stats_user_mode_pk",
      columns: [table.userId, table.mode],
    }),
    check(
      "player_mode_stats_mode_normalized",
      sql`${table.mode} = lower(trim(${table.mode})) AND ${table.mode} IN ('ranked', 'casual')`,
    ),
    check(
      "player_mode_stats_rating_range",
      sql`${table.rating} BETWEEN 0 AND 5000
        AND ${table.peakRating} BETWEEN ${table.rating} AND 5000`,
    ),
    check(
      "player_mode_stats_counts_nonnegative",
      sql`${table.gamesPlayed} >= 0 AND ${table.wins} >= 0 AND ${table.losses} >= 0
        AND ${table.draws} >= 0 AND ${table.bestWinStreak} >= 0`,
    ),
    check(
      "player_mode_stats_totals_match",
      sql`${table.gamesPlayed} = ${table.wins} + ${table.losses} + ${table.draws}`,
    ),
    index("player_mode_stats_leaderboard_idx").on(
      table.mode,
      table.rating,
      table.gamesPlayed,
      table.userId,
    ),
  ],
);

export const matches = sqliteTable(
  "matches",
  {
    id: text("id").primaryKey().notNull(),
    matchKey: text("match_key").notNull(),
    roomCode: text("room_code"),
    mode: text("mode", { enum: gameModes }).notNull(),
    turnDurationMs: integer("turn_duration_ms").notNull().default(30_000),
    blackUserId: text("black_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    whiteUserId: text("white_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    status: text("status", { enum: matchStatuses }).notNull().default("waiting"),
    result: text("result", { enum: matchResults }),
    winnerUserId: text("winner_user_id").references(() => profiles.userId, {
      onDelete: "restrict",
    }),
    blackScore: integer("black_score"),
    whiteScore: integer("white_score"),
    moveCount: integer("move_count").notNull().default(0),
    moveLogJson: text("move_log_json").notNull().default("[]"),
    finalPosition: text("final_position"),
    terminationReason: text("termination_reason"),
    createdAt: integer("created_at").notNull().default(nowMs),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
  },
  (table) => [
    check(
      "matches_key_normalized",
      sql`${table.matchKey} = lower(trim(${table.matchKey}))
        AND length(${table.matchKey}) BETWEEN 8 AND 96`,
    ),
    check(
      "matches_room_code_format",
      sql`${table.roomCode} IS NULL
        OR (length(${table.roomCode}) = 6
          AND ${table.roomCode} = upper(trim(${table.roomCode}))
          AND ${table.roomCode} NOT GLOB '*[^A-Z0-9]*')`,
    ),
    check(
      "matches_mode_normalized",
      sql`${table.mode} = lower(trim(${table.mode}))
        AND ${table.mode} IN ('ranked', 'casual', 'friend')`,
    ),
    check(
      "matches_turn_duration_value",
      sql`${table.turnDurationMs} IN (15000, 30000, 60000)`,
    ),
    check("matches_players_distinct", sql`${table.blackUserId} <> ${table.whiteUserId}`),
    check(
      "matches_status_value",
      sql`${table.status} IN ('waiting', 'active', 'completed', 'aborted')`,
    ),
    check(
      "matches_result_value",
      sql`${table.result} IS NULL
        OR ${table.result} IN ('black_win', 'white_win', 'draw', 'aborted')`,
    ),
    check(
      "matches_score_pair",
      sql`(${table.blackScore} IS NULL AND ${table.whiteScore} IS NULL)
        OR (${table.blackScore} BETWEEN 0 AND 64 AND ${table.whiteScore} BETWEEN 0 AND 64
          AND ${table.blackScore} + ${table.whiteScore} BETWEEN 4 AND 64)`,
    ),
    check("matches_move_count_range", sql`${table.moveCount} BETWEEN 0 AND 60`),
    check(
      "matches_move_log_json",
      sql`json_valid(${table.moveLogJson}) AND json_type(${table.moveLogJson}) = 'array'`,
    ),
    check(
      "matches_result_winner_consistent",
      sql`(${table.result} IS NULL AND ${table.winnerUserId} IS NULL)
        OR (${table.result} = 'black_win' AND ${table.winnerUserId} = ${table.blackUserId})
        OR (${table.result} = 'white_win' AND ${table.winnerUserId} = ${table.whiteUserId})
        OR (${table.result} IN ('draw', 'aborted') AND ${table.winnerUserId} IS NULL)`,
    ),
    check(
      "matches_status_result_consistent",
      sql`(${table.status} IN ('waiting', 'active')
          AND ${table.result} IS NULL AND ${table.finishedAt} IS NULL)
        OR (${table.status} = 'completed'
          AND ${table.result} IN ('black_win', 'white_win', 'draw')
          AND ${table.finishedAt} IS NOT NULL)
        OR (${table.status} = 'aborted'
          AND ${table.result} = 'aborted' AND ${table.finishedAt} IS NOT NULL)`,
    ),
    check(
      "matches_timestamps_order",
      sql`(${table.startedAt} IS NULL OR ${table.startedAt} >= ${table.createdAt})
        AND (${table.finishedAt} IS NULL
          OR (${table.startedAt} IS NOT NULL AND ${table.finishedAt} >= ${table.startedAt}))`,
    ),
    unique("matches_key_unique").on(table.matchKey),
    unique("matches_room_code_unique").on(table.roomCode),
    index("matches_black_created_idx").on(table.blackUserId, table.createdAt),
    index("matches_white_created_idx").on(table.whiteUserId, table.createdAt),
    index("matches_status_created_idx").on(table.status, table.createdAt),
  ],
);

export const ratingEvents = sqliteTable(
  "rating_events",
  {
    id: text("id").primaryKey().notNull(),
    matchId: text("match_id")
      .notNull()
      .unique()
      .references(() => matches.id, { onDelete: "cascade" }),
    blackUserId: text("black_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    whiteUserId: text("white_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    blackRatingBefore: integer("black_rating_before").notNull(),
    blackRatingAfter: integer("black_rating_after").notNull(),
    blackRatingDelta: integer("black_rating_delta").notNull(),
    whiteRatingBefore: integer("white_rating_before").notNull(),
    whiteRatingAfter: integer("white_rating_after").notNull(),
    whiteRatingDelta: integer("white_rating_delta").notNull(),
    createdAt: integer("created_at").notNull().default(nowMs),
  },
  (table) => [
    check("rating_events_players_distinct", sql`${table.blackUserId} <> ${table.whiteUserId}`),
    check(
      "rating_events_rating_range",
      sql`${table.blackRatingBefore} BETWEEN 0 AND 5000
        AND ${table.blackRatingAfter} BETWEEN 0 AND 5000
        AND ${table.whiteRatingBefore} BETWEEN 0 AND 5000
        AND ${table.whiteRatingAfter} BETWEEN 0 AND 5000`,
    ),
    check(
      "rating_events_black_delta_consistent",
      sql`${table.blackRatingAfter} = ${table.blackRatingBefore} + ${table.blackRatingDelta}`,
    ),
    check(
      "rating_events_white_delta_consistent",
      sql`${table.whiteRatingAfter} = ${table.whiteRatingBefore} + ${table.whiteRatingDelta}`,
    ),
    index("rating_events_black_created_idx").on(table.blackUserId, table.createdAt),
    index("rating_events_white_created_idx").on(table.whiteUserId, table.createdAt),
  ],
);

export const chatMessages = sqliteTable(
  "chat_messages",
  {
    id: text("id").primaryKey().notNull(),
    matchId: text("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    senderUserId: text("sender_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    clientMessageKey: text("client_message_key").notNull(),
    body: text("body").notNull(),
    status: text("status", { enum: ["visible", "hidden", "deleted"] })
      .notNull()
      .default("visible"),
    createdAt: integer("created_at").notNull().default(nowMs),
    editedAt: integer("edited_at"),
  },
  (table) => [
    check(
      "chat_messages_client_key_normalized",
      sql`${table.clientMessageKey} = lower(trim(${table.clientMessageKey}))
        AND length(${table.clientMessageKey}) BETWEEN 8 AND 96`,
    ),
    check(
      "chat_messages_body_shape",
      sql`${table.body} = trim(${table.body}) AND length(${table.body}) BETWEEN 1 AND 80`,
    ),
    check(
      "chat_messages_status_value",
      sql`${table.status} IN ('visible', 'hidden', 'deleted')`,
    ),
    check(
      "chat_messages_timestamps_order",
      sql`${table.editedAt} IS NULL OR ${table.editedAt} >= ${table.createdAt}`,
    ),
    unique("chat_messages_client_unique").on(
      table.matchId,
      table.senderUserId,
      table.clientMessageKey,
    ),
    index("chat_messages_match_created_idx").on(table.matchId, table.createdAt, table.id),
  ],
);

export const reports = sqliteTable(
  "reports",
  {
    id: text("id").primaryKey().notNull(),
    reporterUserId: text("reporter_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    reportedUserId: text("reported_user_id").references(() => profiles.userId, {
      onDelete: "restrict",
    }),
    targetType: text("target_type", { enum: ["user", "match", "chat_message"] }).notNull(),
    targetId: text("target_id").notNull(),
    targetKey: text("target_key").notNull(),
    contextMatchId: text("context_match_id").references(() => matches.id, {
      onDelete: "set null",
    }),
    reasonKey: text("reason_key", {
      enum: ["abuse", "cheating", "spam", "inappropriate_name", "other"],
    }).notNull(),
    details: text("details"),
    snapshotJson: text("snapshot_json").notNull().default("{}"),
    status: text("status", { enum: reportStatuses }).notNull().default("open"),
    assignedAdminUserId: text("assigned_admin_user_id").references(() => profiles.userId, {
      onDelete: "set null",
    }),
    resolutionNote: text("resolution_note"),
    createdAt: integer("created_at").notNull().default(nowMs),
    updatedAt: integer("updated_at").notNull().default(nowMs),
    resolvedAt: integer("resolved_at"),
  },
  (table) => [
    check(
      "reports_target_type_value",
      sql`${table.targetType} IN ('user', 'match', 'chat_message')`,
    ),
    check(
      "reports_target_key_normalized",
      sql`${table.targetKey} = ${table.targetType} || ':' || ${table.targetId}
        AND ${table.targetKey} = lower(trim(${table.targetKey}))`,
    ),
    check(
      "reports_reason_key_normalized",
      sql`${table.reasonKey} = lower(trim(${table.reasonKey}))
        AND ${table.reasonKey} IN ('abuse', 'cheating', 'spam', 'inappropriate_name', 'other')`,
    ),
    check(
      "reports_not_self_target",
      sql`${table.reportedUserId} IS NULL OR ${table.reportedUserId} <> ${table.reporterUserId}`,
    ),
    check(
      "reports_details_shape",
      sql`${table.details} IS NULL
        OR (${table.details} = trim(${table.details}) AND length(${table.details}) <= 1000)`,
    ),
    check("reports_snapshot_json", sql`json_valid(${table.snapshotJson})`),
    check(
      "reports_status_value",
      sql`${table.status} IN ('open', 'reviewing', 'resolved', 'dismissed')`,
    ),
    check(
      "reports_resolution_consistent",
      sql`(${table.status} IN ('open', 'reviewing') AND ${table.resolvedAt} IS NULL)
        OR (${table.status} IN ('resolved', 'dismissed') AND ${table.resolvedAt} IS NOT NULL)`,
    ),
    check(
      "reports_timestamps_order",
      sql`${table.updatedAt} >= ${table.createdAt}
        AND (${table.resolvedAt} IS NULL OR ${table.resolvedAt} >= ${table.createdAt})`,
    ),
    unique("reports_reporter_target_unique").on(table.reporterUserId, table.targetKey),
    index("reports_status_created_idx").on(table.status, table.createdAt, table.id),
    index("reports_reported_user_idx").on(table.reportedUserId, table.createdAt),
  ],
);

export const adminActions = sqliteTable(
  "admin_actions",
  {
    id: text("id").primaryKey().notNull(),
    requestKey: text("request_key").notNull(),
    adminUserId: text("admin_user_id")
      .notNull()
      .references(() => profiles.userId, { onDelete: "restrict" }),
    actionType: text("action_type").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    reportId: text("report_id").references(() => reports.id, { onDelete: "set null" }),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull().default(nowMs),
  },
  (table) => [
    check(
      "admin_actions_request_key_normalized",
      sql`${table.requestKey} = lower(trim(${table.requestKey}))
        AND length(${table.requestKey}) BETWEEN 8 AND 96`,
    ),
    check(
      "admin_actions_type_normalized",
      sql`${table.actionType} = lower(trim(${table.actionType}))
        AND length(${table.actionType}) BETWEEN 3 AND 64`,
    ),
    check(
      "admin_actions_target_normalized",
      sql`${table.targetType} = lower(trim(${table.targetType}))
        AND ${table.targetId} = lower(trim(${table.targetId}))
        AND length(${table.targetType}) BETWEEN 3 AND 32
        AND length(${table.targetId}) BETWEEN 3 AND 96`,
    ),
    check("admin_actions_metadata_json", sql`json_valid(${table.metadataJson})`),
    unique("admin_actions_request_unique").on(table.requestKey),
    index("admin_actions_admin_created_idx").on(table.adminUserId, table.createdAt),
    index("admin_actions_target_created_idx").on(
      table.targetType,
      table.targetId,
      table.createdAt,
    ),
  ],
);

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;
export type FriendRequest = typeof friendRequests.$inferSelect;
export type Friendship = typeof friendships.$inferSelect;
export type Block = typeof blocks.$inferSelect;
export type PlayerModeStats = typeof playerModeStats.$inferSelect;
export type Match = typeof matches.$inferSelect;
export type RatingEvent = typeof ratingEvents.$inferSelect;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type Report = typeof reports.$inferSelect;
export type AdminAction = typeof adminActions.$inferSelect;
