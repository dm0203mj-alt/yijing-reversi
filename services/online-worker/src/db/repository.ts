import { ApiError, mapDatabaseError } from "../api/errors";
import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from "./d1";
import { generatePlayerId, generateRecordId } from "./ids";
import { makeReportTargetKey, makeUserPair, normalizeLookupKey } from "./keys";
import type {
  BlockView,
  BootstrapInput,
  CreateReportInput,
  FriendRequestView,
  FriendshipView,
  MatchView,
  ModeStatsView,
  ProfilePatch,
  ProfileView,
  PublicPlayerView,
  ReportView,
  StatsMode,
} from "./models";

interface RepositoryOptions {
  now?: () => number;
  playerId?: () => string;
  recordId?: (prefix: string) => string;
}

interface ProfileRow {
  user_id: string;
  player_id: string;
  handle: string;
  display_name: string;
  avatar_url: string | null;
  bio: string | null;
  email_recovery_enabled: number;
  created_at: number;
  updated_at: number;
  ranked_rating: number | null;
  ranked_peak_rating: number | null;
  ranked_games: number | null;
  ranked_wins: number | null;
  ranked_losses: number | null;
  ranked_draws: number | null;
  casual_rating: number | null;
  casual_peak_rating: number | null;
  casual_games: number | null;
  casual_wins: number | null;
  casual_losses: number | null;
  casual_draws: number | null;
}

interface PublicPlayerRow {
  user_id: string;
  player_id: string;
  handle: string;
  display_name: string;
  avatar_url: string | null;
  rating: number | null;
}

interface FriendRequestRow extends PublicPlayerRow {
  request_id: string;
  requested_by_user_id: string;
  request_status: FriendRequestView["status"];
  request_created_at: number;
  request_updated_at: number;
}

interface FriendshipRow extends PublicPlayerRow {
  friendship_id: string;
  friendship_created_at: number;
}

interface BlockRow {
  block_id: string;
  player_id: string;
  handle: string;
  display_name: string;
  avatar_url: string | null;
  block_created_at: number;
}

interface MatchRow {
  id: string;
  mode: MatchView["mode"];
  room_code: string | null;
  turn_duration_ms: MatchView["turnDurationMs"];
  black_user_id: string;
  white_user_id: string;
  status: MatchView["status"];
  result: MatchView["result"];
  black_score: number | null;
  white_score: number | null;
  move_count: number;
  move_log_json: string;
  final_position: string | null;
  termination_reason: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  black_player_id: string;
  black_handle: string;
  black_display_name: string;
  black_avatar_url: string | null;
  black_rating: number | null;
  white_player_id: string;
  white_handle: string;
  white_display_name: string;
  white_avatar_url: string | null;
  white_rating: number | null;
}

interface ReportRow {
  id: string;
  target_type: ReportView["targetType"];
  target_id: string;
  reason_key: ReportView["reason"];
  details: string | null;
  status: ReportView["status"];
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

const PROFILE_SELECT = `
  SELECT p.user_id, p.player_id, p.handle, p.display_name, p.avatar_url, p.bio,
         p.email_recovery_enabled, p.created_at, p.updated_at,
         rs.rating AS ranked_rating, rs.peak_rating AS ranked_peak_rating,
         rs.games_played AS ranked_games, rs.wins AS ranked_wins,
         rs.losses AS ranked_losses, rs.draws AS ranked_draws,
         cs.rating AS casual_rating, cs.peak_rating AS casual_peak_rating,
         cs.games_played AS casual_games, cs.wins AS casual_wins,
         cs.losses AS casual_losses, cs.draws AS casual_draws
    FROM profiles p
    LEFT JOIN player_mode_stats rs ON rs.user_id = p.user_id AND rs.mode = 'ranked'
    LEFT JOIN player_mode_stats cs ON cs.user_id = p.user_id AND cs.mode = 'casual'`;

const MATCH_SELECT = `
  SELECT m.id, m.mode, m.room_code, m.turn_duration_ms,
         m.black_user_id, m.white_user_id, m.status, m.result,
         m.black_score, m.white_score, m.move_count, m.move_log_json,
         m.final_position, m.termination_reason,
         m.created_at, m.started_at, m.finished_at,
         bp.player_id AS black_player_id, bp.handle AS black_handle,
         bp.display_name AS black_display_name, bp.avatar_url AS black_avatar_url,
         br.rating AS black_rating,
         wp.player_id AS white_player_id, wp.handle AS white_handle,
         wp.display_name AS white_display_name, wp.avatar_url AS white_avatar_url,
         wr.rating AS white_rating
    FROM matches m
    JOIN profiles bp ON bp.user_id = m.black_user_id
    JOIN profiles wp ON wp.user_id = m.white_user_id
    LEFT JOIN player_mode_stats br ON br.user_id = bp.user_id AND br.mode = 'ranked'
    LEFT JOIN player_mode_stats wr ON wr.user_id = wp.user_id AND wr.mode = 'ranked'`;

export class OnlineRepository {
  private readonly now: () => number;
  private readonly nextPlayerId: () => string;
  private readonly nextRecordId: (prefix: string) => string;

  constructor(
    private readonly db: D1DatabaseLike,
    options: RepositoryOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.nextPlayerId = options.playerId ?? generatePlayerId;
    this.nextRecordId = options.recordId ?? generateRecordId;
  }

  async bootstrapProfile(userId: string, input: BootstrapInput): Promise<ProfileView> {
    const existing = await this.getProfileOrNull(userId);
    if (existing) {
      const username = input.username ?? existing.username;
      const timestamp = this.now();
      try {
        await this.run(
          this.statement(
            `UPDATE profiles
                SET handle = ?, handle_key = ?, avatar_url = ?,
                    email_recovery_enabled = ?, updated_at = ?
              WHERE user_id = ?`,
            username,
            normalizeLookupKey(username),
            input.avatarUrl ?? null,
            input.emailRecoveryEnabled ? 1 : 0,
            timestamp,
            userId,
          ),
        );
      } catch (error) {
        mapDatabaseError(error, "无法同步可信账号资料。");
      }
      await this.ensureStatsRows(userId);
      return (await this.getProfileOrNull(userId)) ?? existing;
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const playerId = this.nextPlayerId();
      if (!/^[A-Z0-9]{8}$/.test(playerId)) {
        throw new Error("playerId generator must return eight uppercase alphanumeric characters");
      }
      const username = input.username ?? `player-${playerId.toLowerCase()}`;
      const handleKey = normalizeLookupKey(username);
      const displayName = input.displayName ?? username;
      const timestamp = this.now();

      try {
        await this.batch([
          this.statement(
            `INSERT INTO profiles
              (user_id, player_id, handle, handle_key, display_name, avatar_url,
               email_recovery_enabled, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO NOTHING`,
            userId,
            playerId,
            username,
            handleKey,
            displayName,
            input.avatarUrl ?? null,
            input.emailRecoveryEnabled ? 1 : 0,
            timestamp,
            timestamp,
          ),
          this.statsInsert(userId, "ranked", timestamp),
          this.statsInsert(userId, "casual", timestamp),
        ]);
      } catch (error) {
        const racedProfile = await this.getProfileOrNull(userId);
        if (racedProfile) return racedProfile;
        if (/profiles\.player_id|profiles_player_id_unique/i.test(errorMessage(error))) {
          continue;
        }
        mapDatabaseError(error, "无法创建玩家档案。");
      }

      const created = await this.getProfileOrNull(userId);
      if (created) return created;
    }
    throw new ApiError(409, "conflict", "无法分配唯一玩家 ID，请稍后重试。");
  }

  async getMe(userId: string): Promise<ProfileView> {
    const profile = await this.getProfileOrNull(userId);
    if (!profile) {
      throw new ApiError(404, "profile_not_found", "玩家档案尚未初始化。");
    }
    return profile;
  }

  async updateMe(userId: string, patch: ProfilePatch): Promise<ProfileView> {
    await this.getMe(userId);
    const assignments: string[] = [];
    const values: unknown[] = [];

    if (patch.displayName !== undefined) {
      assignments.push("display_name = ?");
      values.push(patch.displayName);
    }
    if (patch.bio !== undefined) {
      assignments.push("bio = ?");
      values.push(patch.bio);
    }
    if (assignments.length === 0) {
      throw new ApiError(400, "validation_failed", "至少需要提供一个可更新字段。");
    }
    assignments.push("updated_at = ?");
    values.push(this.now(), userId);

    try {
      await this.run(
        this.statement(`UPDATE profiles SET ${assignments.join(", ")} WHERE user_id = ?`, ...values),
      );
    } catch (error) {
      mapDatabaseError(error, "无法更新玩家档案。");
    }
    return this.getMe(userId);
  }

  async searchPlayers(userId: string, query: string, limit: number): Promise<PublicPlayerView[]> {
    const normalized = normalizeLookupKey(query);
    const playerPrefix = `${normalized.toUpperCase()}%`;
    const handlePattern = `%${escapeLike(normalized)}%`;
    const rows = await this.all<PublicPlayerRow>(
      this.statement(
        `SELECT p.user_id, p.player_id, p.handle, p.display_name, p.avatar_url,
                COALESCE(s.rating, 1200) AS rating
           FROM profiles p
           LEFT JOIN player_mode_stats s
             ON s.user_id = p.user_id AND s.mode = 'ranked'
          WHERE p.user_id <> ?
            AND p.status = 'active'
            AND (p.player_id LIKE ? OR p.handle_key LIKE ? ESCAPE '\\')
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_user_id = ? AND b.blocked_user_id = p.user_id)
                  OR (b.blocker_user_id = p.user_id AND b.blocked_user_id = ?)
            )
          ORDER BY CASE WHEN p.player_id = ? THEN 0 ELSE 1 END,
                   p.handle_key, p.player_id
          LIMIT ?`,
        userId,
        playerPrefix,
        handlePattern,
        userId,
        userId,
        normalized.toUpperCase(),
        limit,
      ),
    );
    return rows.map(publicPlayer);
  }

  async listFriends(userId: string): Promise<FriendshipView[]> {
    const rows = await this.all<FriendshipRow>(
      this.statement(
        `SELECT f.id AS friendship_id, f.created_at AS friendship_created_at,
                p.user_id, p.player_id, p.handle, p.display_name, p.avatar_url,
                COALESCE(s.rating, 1200) AS rating
           FROM friendships f
           JOIN profiles p ON p.user_id = CASE
             WHEN f.user_low_id = ? THEN f.user_high_id ELSE f.user_low_id END
          LEFT JOIN player_mode_stats s
             ON s.user_id = p.user_id AND s.mode = 'ranked'
          WHERE (f.user_low_id = ? OR f.user_high_id = ?)
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_user_id = ? AND b.blocked_user_id = p.user_id)
                  OR (b.blocker_user_id = p.user_id AND b.blocked_user_id = ?)
            )
          ORDER BY p.handle_key, p.player_id`,
        userId,
        userId,
        userId,
        userId,
        userId,
      ),
    );
    return rows.map((row) => ({
      id: row.friendship_id,
      player: publicPlayer(row),
      createdAt: row.friendship_created_at,
    }));
  }

  async sendFriendRequest(userId: string, targetPlayerId: string): Promise<FriendRequestView> {
    const target = await this.playerByPublicId(targetPlayerId);
    if (target.user_id === userId) {
      throw new ApiError(400, "validation_failed", "不能向自己发送好友请求。");
    }
    await this.assertNotBlocked(userId, target.user_id);
    const pair = makeUserPair(userId, target.user_id);

    const friendship = await this.first<{ id: string }>(
      this.statement(
        `SELECT id FROM friendships WHERE user_low_id = ? AND user_high_id = ?`,
        pair.userLowId,
        pair.userHighId,
      ),
    );
    if (friendship) {
      throw new ApiError(409, "already_friends", "你们已经是好友。");
    }

    const existing = await this.first<{
      id: string;
      status: FriendRequestView["status"];
    }>(
      this.statement(
        `SELECT id, status FROM friend_requests
          WHERE user_low_id = ? AND user_high_id = ?`,
        pair.userLowId,
        pair.userHighId,
      ),
    );
    const timestamp = this.now();
    let requestId: string;
    if (existing?.status === "pending") {
      throw new ApiError(409, "conflict", "该好友请求已存在。");
    } else if (existing) {
      requestId = existing.id;
      try {
        await this.run(
          this.statement(
            `UPDATE friend_requests
                SET requested_by_user_id = ?, status = 'pending',
                    updated_at = ?, responded_at = NULL
              WHERE id = ?`,
            userId,
            timestamp,
            requestId,
          ),
        );
      } catch (error) {
        throwSocialConstraint(error);
      }
    } else {
      requestId = this.nextRecordId("frq");
      try {
        await this.run(
          this.statement(
            `INSERT INTO friend_requests
              (id, user_low_id, user_high_id, requested_by_user_id,
               status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
            requestId,
            pair.userLowId,
            pair.userHighId,
            userId,
            timestamp,
            timestamp,
          ),
        );
      } catch (error) {
        throwSocialConstraint(error);
      }
    }

    return {
      id: requestId,
      direction: "outgoing",
      status: "pending",
      player: publicPlayer(target),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  async listFriendRequests(userId: string): Promise<FriendRequestView[]> {
    const rows = await this.all<FriendRequestRow>(
      this.statement(
        `SELECT fr.id AS request_id, fr.requested_by_user_id,
                fr.status AS request_status, fr.created_at AS request_created_at,
                fr.updated_at AS request_updated_at,
                p.user_id, p.player_id, p.handle, p.display_name, p.avatar_url,
                COALESCE(s.rating, 1200) AS rating
           FROM friend_requests fr
           JOIN profiles p ON p.user_id = CASE
             WHEN fr.user_low_id = ? THEN fr.user_high_id ELSE fr.user_low_id END
           LEFT JOIN player_mode_stats s
             ON s.user_id = p.user_id AND s.mode = 'ranked'
          WHERE (fr.user_low_id = ? OR fr.user_high_id = ?)
            AND fr.status = 'pending'
          ORDER BY fr.created_at DESC, fr.id`,
        userId,
        userId,
        userId,
      ),
    );
    return rows.map((row) => ({
      id: row.request_id,
      direction: row.requested_by_user_id === userId ? "outgoing" : "incoming",
      status: row.request_status,
      player: publicPlayer(row),
      createdAt: row.request_created_at,
      updatedAt: row.request_updated_at,
    }));
  }

  async acceptFriendRequest(userId: string, requestId: string): Promise<FriendshipView> {
    const request = await this.pendingRequestForRecipient(userId, requestId);
    await this.assertNotBlocked(request.user_low_id, request.user_high_id);
    const timestamp = this.now();
    const friendshipId = this.nextRecordId("frd");
    let results: Array<D1ResultLike<unknown>>;
    try {
      results = await this.batch([
        this.statement(
          `UPDATE friend_requests
              SET status = 'accepted', updated_at = ?, responded_at = ?
            WHERE id = ? AND status = 'pending'
              AND requested_by_user_id <> ?
              AND (user_low_id = ? OR user_high_id = ?)
              AND NOT EXISTS (
                SELECT 1 FROM blocks b
                 WHERE (b.blocker_user_id = user_low_id AND b.blocked_user_id = user_high_id)
                    OR (b.blocker_user_id = user_high_id AND b.blocked_user_id = user_low_id)
              )`,
          timestamp,
          timestamp,
          requestId,
          userId,
          userId,
          userId,
        ),
        this.statement(
          `INSERT INTO friendships
            (id, user_low_id, user_high_id, created_from_request_id, created_at)
           SELECT ?, fr.user_low_id, fr.user_high_id, fr.id, ?
             FROM friend_requests fr
            WHERE fr.id = ? AND fr.status = 'accepted'
              AND NOT EXISTS (
                SELECT 1 FROM blocks b
                 WHERE (b.blocker_user_id = fr.user_low_id AND b.blocked_user_id = fr.user_high_id)
                    OR (b.blocker_user_id = fr.user_high_id AND b.blocked_user_id = fr.user_low_id)
              )
           ON CONFLICT(user_low_id, user_high_id) DO NOTHING`,
          friendshipId,
          timestamp,
          requestId,
        ),
      ]);
    } catch (error) {
      throwSocialConstraint(error);
    }
    if (changes(results[0]) !== 1) {
      await this.assertNotBlocked(request.user_low_id, request.user_high_id);
      throw new ApiError(409, "conflict", "好友请求状态已发生变化。");
    }
    const target = await this.playerByUserId(
      request.user_low_id === userId ? request.user_high_id : request.user_low_id,
    );
    const row = await this.first<{ id: string; created_at: number }>(
      this.statement(
        `SELECT id, created_at FROM friendships
          WHERE user_low_id = ? AND user_high_id = ?`,
        request.user_low_id,
        request.user_high_id,
      ),
    );
    if (!row) {
      await this.assertNotBlocked(request.user_low_id, request.user_high_id);
      throw new ApiError(409, "conflict", "好友关系状态已发生变化。");
    }
    return { id: row.id, player: publicPlayer(target), createdAt: row.created_at };
  }

  async declineFriendRequest(userId: string, requestId: string): Promise<{ declined: true }> {
    await this.pendingRequestForRecipient(userId, requestId);
    const timestamp = this.now();
    const result = await this.run(
      this.statement(
        `UPDATE friend_requests
            SET status = 'declined', updated_at = ?, responded_at = ?
          WHERE id = ? AND status = 'pending'
            AND requested_by_user_id <> ?
            AND (user_low_id = ? OR user_high_id = ?)`,
        timestamp,
        timestamp,
        requestId,
        userId,
        userId,
        userId,
      ),
    );
    if (changes(result) !== 1) {
      throw new ApiError(409, "conflict", "好友请求状态已发生变化。");
    }
    return { declined: true };
  }

  async deleteFriend(userId: string, targetPlayerId: string): Promise<{ deleted: true }> {
    const target = await this.playerByPublicId(targetPlayerId);
    const pair = makeUserPair(userId, target.user_id);
    const result = await this.run(
      this.statement(
        `DELETE FROM friendships WHERE user_low_id = ? AND user_high_id = ?`,
        pair.userLowId,
        pair.userHighId,
      ),
    );
    if (changes(result) !== 1) {
      throw new ApiError(404, "not_found", "好友关系不存在。");
    }
    return { deleted: true };
  }

  async blockPlayer(userId: string, targetPlayerId: string): Promise<{ blocked: true }> {
    const target = await this.playerByPublicId(targetPlayerId);
    if (target.user_id === userId) {
      throw new ApiError(400, "validation_failed", "不能拉黑自己。");
    }
    const pair = makeUserPair(userId, target.user_id);
    const timestamp = this.now();
    await this.batch([
      this.statement(
        `INSERT INTO blocks
          (id, blocker_user_id, blocked_user_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(blocker_user_id, blocked_user_id) DO NOTHING`,
        this.nextRecordId("blk"),
        userId,
        target.user_id,
        timestamp,
      ),
      this.statement(
        `DELETE FROM friendships WHERE user_low_id = ? AND user_high_id = ?`,
        pair.userLowId,
        pair.userHighId,
      ),
      this.statement(
        `UPDATE friend_requests
            SET status = 'cancelled', updated_at = ?, responded_at = ?
          WHERE user_low_id = ? AND user_high_id = ? AND status = 'pending'`,
        timestamp,
        timestamp,
        pair.userLowId,
        pair.userHighId,
      ),
    ]);
    return { blocked: true };
  }

  async unblockPlayer(userId: string, targetPlayerId: string): Promise<{ unblocked: true }> {
    const target = await this.playerByPublicId(targetPlayerId);
    await this.run(
      this.statement(
        `DELETE FROM blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
        userId,
        target.user_id,
      ),
    );
    return { unblocked: true };
  }

  async listBlocks(userId: string): Promise<BlockView[]> {
    const rows = await this.all<BlockRow>(
      this.statement(
        `SELECT b.id AS block_id, b.created_at AS block_created_at,
                p.player_id, p.handle, p.display_name, p.avatar_url
           FROM blocks b
           JOIN profiles p ON p.user_id = b.blocked_user_id
          WHERE b.blocker_user_id = ?
          ORDER BY b.created_at DESC, b.id`,
        userId,
      ),
    );
    return rows.map((row) => ({
      id: row.block_id,
      player: {
        playerId: row.player_id,
        username: row.handle,
        displayName: row.display_name,
        avatarUrl: row.avatar_url,
      },
      createdAt: row.block_created_at,
    }));
  }

  async listMatches(userId: string, limit: number): Promise<MatchView[]> {
    const rows = await this.all<MatchRow>(
      this.statement(
        `${MATCH_SELECT}
          WHERE m.black_user_id = ? OR m.white_user_id = ?
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT ?`,
        userId,
        userId,
        limit,
      ),
    );
    return rows.map((row) => matchView(row, userId));
  }

  async getMatch(userId: string, matchId: string): Promise<MatchView> {
    const row = await this.first<MatchRow>(
      this.statement(
        `${MATCH_SELECT}
          WHERE m.id = ? AND (m.black_user_id = ? OR m.white_user_id = ?)`,
        matchId,
        userId,
        userId,
      ),
    );
    if (!row) {
      throw new ApiError(404, "not_found", "比赛不存在或无权查看。");
    }
    return matchView(row, userId);
  }

  async createReport(
    userId: string,
    input: CreateReportInput,
    captureSnapshot?: (matchId: string) => Promise<unknown>,
  ): Promise<ReportView> {
    let targetId = normalizeLookupKey(input.targetId);
    let reportedUserId: string | null = null;
    let contextMatchId: string | null = input.contextMatchId ?? null;

    if (input.targetType === "user") {
      const target = await this.playerByPublicId(input.targetId);
      if (target.user_id === userId) {
        throw new ApiError(400, "validation_failed", "不能举报自己。");
      }
      targetId = target.player_id.toLowerCase();
      reportedUserId = target.user_id;
    } else if (input.targetType === "match") {
      await this.getMatch(userId, input.targetId);
      contextMatchId = input.targetId;
    } else {
      const message = await this.first<{ sender_user_id: string; match_id: string }>(
        this.statement(
          `SELECT cm.sender_user_id, cm.match_id
             FROM chat_messages cm
             JOIN matches m ON m.id = cm.match_id
            WHERE cm.id = ?
              AND (m.black_user_id = ? OR m.white_user_id = ?)`,
          input.targetId,
          userId,
          userId,
        ),
      );
      if (!message) {
        throw new ApiError(404, "not_found", "聊天消息不存在或无权查看。");
      }
      if (message.sender_user_id === userId) {
        throw new ApiError(400, "validation_failed", "不能举报自己的消息。");
      }
      reportedUserId = message.sender_user_id;
      contextMatchId = message.match_id;
    }

    if (input.reportedPlayerId !== undefined) {
      const reported = await this.playerByPublicId(input.reportedPlayerId);
      if (reported.user_id === userId) {
        throw new ApiError(400, "validation_failed", "不能举报自己。");
      }
      if (reportedUserId && reported.user_id !== reportedUserId) {
        throw new ApiError(400, "validation_failed", "被举报玩家与目标不一致。");
      }
      reportedUserId = reported.user_id;
    }

    if (contextMatchId) {
      await this.getMatch(userId, contextMatchId);
    }

    let snapshotJson = "{}";
    if (contextMatchId && captureSnapshot) {
      try {
        const serialized = JSON.stringify(await captureSnapshot(contextMatchId));
        if (serialized.length <= 65_536) snapshotJson = serialized;
      } catch {
        snapshotJson = JSON.stringify({ captured: false, reason: "snapshot_unavailable" });
      }
    }

    const reportId = this.nextRecordId("rpt");
    const timestamp = this.now();
    const targetKey = makeReportTargetKey(input.targetType, targetId);
    try {
      await this.run(
        this.statement(
          `INSERT INTO reports
            (id, reporter_user_id, reported_user_id, target_type, target_id,
             target_key, context_match_id, reason_key, details, snapshot_json, status,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
          reportId,
          userId,
          reportedUserId,
          input.targetType,
          targetId,
          targetKey,
          contextMatchId,
          input.reason,
          input.details ?? null,
          snapshotJson,
          timestamp,
          timestamp,
        ),
      );
    } catch (error) {
      if (/reports\.reporter_user_id|reports_reporter_target_unique/i.test(errorMessage(error))) {
        throw new ApiError(409, "duplicate_report", "你已经举报过该目标。");
      }
      throw error;
    }
    return {
      id: reportId,
      targetType: input.targetType,
      targetId,
      reason: input.reason,
      details: input.details ?? null,
      status: "open",
      createdAt: timestamp,
      updatedAt: timestamp,
      resolvedAt: null,
    };
  }

  async listReports(userId: string, limit: number): Promise<ReportView[]> {
    const rows = await this.all<ReportRow>(
      this.statement(
        `SELECT id, target_type, target_id, reason_key, details, status,
                created_at, updated_at, resolved_at
           FROM reports
          WHERE reporter_user_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
        userId,
        limit,
      ),
    );
    return rows.map((row) => ({
      id: row.id,
      targetType: row.target_type,
      targetId: row.target_id,
      reason: row.reason_key,
      details: row.details,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at,
    }));
  }

  private async getProfileOrNull(userId: string): Promise<ProfileView | null> {
    const row = await this.first<ProfileRow>(
      this.statement(`${PROFILE_SELECT} WHERE p.user_id = ?`, userId),
    );
    return row ? profileView(row) : null;
  }

  private async ensureStatsRows(userId: string): Promise<void> {
    const timestamp = this.now();
    await this.batch([
      this.statsInsert(userId, "ranked", timestamp),
      this.statsInsert(userId, "casual", timestamp),
    ]);
  }

  private statsInsert(userId: string, mode: StatsMode, timestamp: number) {
    return this.statement(
      `INSERT INTO player_mode_stats (user_id, mode, updated_at)
       VALUES (?, ?, ?) ON CONFLICT(user_id, mode) DO NOTHING`,
      userId,
      mode,
      timestamp,
    );
  }

  private async playerByPublicId(playerId: string): Promise<PublicPlayerRow> {
    const row = await this.first<PublicPlayerRow>(
      this.statement(
        `SELECT p.user_id, p.player_id, p.handle, p.display_name, p.avatar_url,
                COALESCE(s.rating, 1200) AS rating
           FROM profiles p
           LEFT JOIN player_mode_stats s
             ON s.user_id = p.user_id AND s.mode = 'ranked'
          WHERE p.player_id = ? AND p.status = 'active'`,
        playerId.toUpperCase(),
      ),
    );
    if (!row) throw new ApiError(404, "player_not_found", "玩家不存在。");
    return row;
  }

  private async playerByUserId(userId: string): Promise<PublicPlayerRow> {
    const row = await this.first<PublicPlayerRow>(
      this.statement(
        `SELECT p.user_id, p.player_id, p.handle, p.display_name, p.avatar_url,
                COALESCE(s.rating, 1200) AS rating
           FROM profiles p
           LEFT JOIN player_mode_stats s
             ON s.user_id = p.user_id AND s.mode = 'ranked'
          WHERE p.user_id = ?`,
        userId,
      ),
    );
    if (!row) throw new ApiError(404, "player_not_found", "玩家不存在。");
    return row;
  }

  private async assertNotBlocked(firstUserId: string, secondUserId: string): Promise<void> {
    const row = await this.first<{ blocked: number }>(
      this.statement(
        `SELECT 1 AS blocked FROM blocks
          WHERE (blocker_user_id = ? AND blocked_user_id = ?)
             OR (blocker_user_id = ? AND blocked_user_id = ?)
          LIMIT 1`,
        firstUserId,
        secondUserId,
        secondUserId,
        firstUserId,
      ),
    );
    if (row) {
      throw new ApiError(403, "blocked_relationship", "当前拉黑关系不允许此操作。");
    }
  }

  private async pendingRequestForRecipient(userId: string, requestId: string) {
    const row = await this.first<{
      id: string;
      user_low_id: string;
      user_high_id: string;
      requested_by_user_id: string;
    }>(
      this.statement(
        `SELECT id, user_low_id, user_high_id, requested_by_user_id
           FROM friend_requests
          WHERE id = ? AND status = 'pending'
            AND (user_low_id = ? OR user_high_id = ?)`,
        requestId,
        userId,
        userId,
      ),
    );
    if (!row) {
      throw new ApiError(404, "friend_request_not_found", "好友请求不存在。");
    }
    if (row.requested_by_user_id === userId) {
      throw new ApiError(403, "forbidden", "请求发起方不能接受或拒绝自己的请求。");
    }
    return row;
  }

  private statement(sql: string, ...values: unknown[]): D1PreparedStatementLike {
    return this.db.prepare(sql).bind(...values);
  }

  private async first<T>(statement: D1PreparedStatementLike): Promise<T | null> {
    return statement.first<T>();
  }

  private async all<T>(statement: D1PreparedStatementLike): Promise<T[]> {
    const result = await statement.all<T>();
    ensureSuccess(result);
    return result.results ?? [];
  }

  private async run<T>(statement: D1PreparedStatementLike): Promise<D1ResultLike<T>> {
    const result = await statement.run<T>();
    ensureSuccess(result);
    return result;
  }

  private async batch(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<unknown>>> {
    const results = await this.db.batch(statements);
    for (const result of results) ensureSuccess(result);
    return results;
  }
}

function statsView(
  mode: StatsMode,
  rating: number | null,
  peakRating: number | null,
  games: number | null,
  wins: number | null,
  losses: number | null,
  draws: number | null,
): ModeStatsView {
  const completedGames = games ?? 0;
  const safeWins = wins ?? 0;
  return {
    mode,
    rating: rating ?? 1200,
    peakRating: peakRating ?? 1200,
    wins: safeWins,
    losses: losses ?? 0,
    draws: draws ?? 0,
    completedGames,
    winRate: completedGames === 0 ? null : Math.round((safeWins / completedGames) * 1000) / 10,
  };
}

function profileView(row: ProfileRow): ProfileView {
  return {
    userId: row.user_id,
    playerId: row.player_id,
    username: row.handle,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    emailRecoveryEnabled: row.email_recovery_enabled === 1,
    ranked: statsView(
      "ranked",
      row.ranked_rating,
      row.ranked_peak_rating,
      row.ranked_games,
      row.ranked_wins,
      row.ranked_losses,
      row.ranked_draws,
    ),
    casual: statsView(
      "casual",
      row.casual_rating,
      row.casual_peak_rating,
      row.casual_games,
      row.casual_wins,
      row.casual_losses,
      row.casual_draws,
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicPlayer(row: PublicPlayerRow): PublicPlayerView {
  return {
    playerId: row.player_id,
    username: row.handle,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    rating: row.rating ?? 1200,
  };
}

function matchView(row: MatchRow, userId: string): MatchView {
  const isBlack = row.black_user_id === userId;
  let moveLog: unknown[] = [];
  try {
    const parsed: unknown = JSON.parse(row.move_log_json);
    if (Array.isArray(parsed)) moveLog = parsed;
  } catch {
    // The migration enforces JSON arrays; this protects reads from legacy/manual corruption.
  }
  const opponent: PublicPlayerView = isBlack
    ? {
        playerId: row.white_player_id,
        username: row.white_handle,
        displayName: row.white_display_name,
        avatarUrl: row.white_avatar_url,
        rating: row.white_rating ?? 1200,
      }
    : {
        playerId: row.black_player_id,
        username: row.black_handle,
        displayName: row.black_display_name,
        avatarUrl: row.black_avatar_url,
        rating: row.black_rating ?? 1200,
      };
  return {
    id: row.id,
    mode: row.mode,
    roomCode: row.room_code,
    turnDurationMs: row.turn_duration_ms,
    status: row.status,
    result: row.result,
    color: isBlack ? "black" : "white",
    opponent,
    blackScore: row.black_score,
    whiteScore: row.white_score,
    moveCount: row.move_count,
    moveLog,
    finalPosition: row.final_position,
    terminationReason: row.termination_reason,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function changes(result: D1ResultLike | undefined): number {
  return result?.meta?.changes ?? 0;
}

function ensureSuccess(result: D1ResultLike<unknown>): void {
  if (!result.success) throw new Error(result.error || "D1 statement failed");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwSocialConstraint(error: unknown): never {
  if (/(?:friendship|friend request) pair is blocked/i.test(errorMessage(error))) {
    throw new ApiError(403, "blocked_relationship", "当前拉黑关系不允许此操作。");
  }
  throw error;
}
