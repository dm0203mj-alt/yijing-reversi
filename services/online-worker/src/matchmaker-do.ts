import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from "./db/d1";
import { normalizeClerkAvatarUrl } from "./avatar";
import type {
  DurableObjectStateRuntime,
  DurableObjectStorageRuntime,
  HibernatingWebSocket,
  MatchmakerRuntimeEnv,
  WebSocketResponseInit,
} from "./do-runtime";
import {
  type CooldownLevel,
  type MatchPair,
  MatchmakerCore,
  MatchmakerError,
  type MatchmakerSnapshot,
  type QueueEntry,
  type QueueMode,
} from "./matchmaker-core";
import { consumeRealtimeTicket, type TicketNonceStore } from "./ticket";
import type { RealtimeTicketClaims } from "./validation";
import { settleGame } from "./game-settlement";
import type { RoomSettlement } from "./game-room-core";

const SNAPSHOT_KEY = "matchmaker:state:v1";
const FRIEND_ROOMS_KEY = "matchmaker:friend-rooms:v1";
const FRIEND_INVITES_KEY = "matchmaker:friend-invites:v1";
const CONFIRM_WINDOW_MS = 10_000;
const FRIEND_ROOM_TTL_MS = 30 * 60_000;
const USER_TAG_PREFIX = "user:";
const INTERNAL_HEADER = "X-Yijing-Internal";

interface SocketAttachment {
  version: 1;
  userId: string;
  sessionId: string;
  connectionId: string;
  purpose: "lobby" | "queue";
}

interface PendingFriendRoom {
  code: string;
  hostUserId: string;
  hostSessionId: string;
  turnDurationMs: 15_000 | 30_000 | 60_000;
  createdAt: number;
  expiresAt: number;
}

interface PendingFriendInvite {
  inviteId: string;
  fromUserId: string;
  fromPlayerId: string;
  toUserId: string;
  toPlayerId: string;
  roomCode: string;
  turnDurationMs: 15_000 | 30_000 | 60_000;
  createdAt: number;
  expiresAt: number;
}

export interface MatchmakerDoOptions {
  core?: MatchmakerCore;
  now?: () => number;
  randomUUID?: () => string;
  randomColor?: () => boolean;
  consumeTicket?: (ticket: string) => Promise<RealtimeTicketClaims>;
}

interface CommandEnvelope {
  commandId: string;
  type:
    | "queue.join"
    | "queue.leave"
    | "friend.invite"
    | "friend.invite.decline"
    | "presence.query"
    | "ping";
  payload: Record<string, unknown>;
}

class MatchmakerCommandError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "MatchmakerCommandError";
  }
}

export class MatchmakerDO {
  private core: MatchmakerCore;
  private readonly now: () => number;
  private readonly randomUUID: () => string;
  private readonly randomColor: () => boolean;
  private readonly nonceStore: TicketNonceStore;
  private readonly ready: Promise<void>;
  private readonly consumeTicket: (ticket: string) => Promise<RealtimeTicketClaims>;
  private readonly friendRooms = new Map<string, PendingFriendRoom>();
  private readonly friendInvites = new Map<string, PendingFriendInvite>();

  constructor(
    private readonly state: DurableObjectStateRuntime,
    private readonly env: MatchmakerRuntimeEnv,
    options: MatchmakerDoOptions = {},
  ) {
    this.core = options.core ?? new MatchmakerCore();
    this.now = options.now ?? Date.now;
    this.randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
    this.randomColor =
      options.randomColor ??
      (() => {
        const byte = new Uint8Array(1);
        crypto.getRandomValues(byte);
        return (byte[0] ?? 0) % 2 === 0;
      });
    this.nonceStore = new DurableObjectTicketNonceStore(state.storage, this.now);
    this.consumeTicket =
      options.consumeTicket ??
      ((ticket) =>
        consumeRealtimeTicket(ticket, {
          secret: this.env.TICKET_SIGNING_SECRET,
          now: this.now,
          nonceStore: this.nonceStore,
        }));

    this.ready = options.core
      ? Promise.resolve()
        : Promise.all([
          this.state.storage.get<MatchmakerSnapshot>(SNAPSHOT_KEY),
          this.state.storage.get<PendingFriendRoom[]>(FRIEND_ROOMS_KEY),
          this.state.storage.get<PendingFriendInvite[]>(FRIEND_INVITES_KEY),
        ]).then(([snapshot, friendRooms, friendInvites]) => {
          if (snapshot) this.core = new MatchmakerCore(snapshot);
          for (const room of friendRooms ?? []) this.friendRooms.set(room.code, room);
          for (const invite of friendInvites ?? []) this.friendInvites.set(invite.inviteId, invite);
        });
    this.state.blockConcurrencyWhile?.(() => this.ready);
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === "/connect") return this.connect(request);
    if (url.pathname === "/internal/cooldown") return this.setCooldown(request);
    if (url.pathname === "/internal/match-complete") return this.releaseMatch(request);
    if (url.pathname === "/internal/settle") return this.settleMatch(request);
    if (url.pathname === "/internal/activate") return this.activateMatch(request);
    if (url.pathname === "/internal/friend/create") return this.createFriendRoom(request);
    if (url.pathname === "/internal/friend/join") return this.joinFriendRoom(request);
    return json({ error: { code: "not_found", message: "Route not found." } }, 404);
  }

  async alarm(): Promise<void> {
    await this.ready;
    const now = this.now();
    const result = await this.core.alarm(now, (first, second) => this.canPair(first, second));
    this.notifyExpired(result.expired);
    this.pruneFriendRooms(now);
    this.pruneFriendInvites(now);
    await this.createMatches(result.matches, now);
    for (const entry of this.core.snapshot(now).entries) {
      this.sendQueueStatus(entry, now);
    }
    await this.persistAndSchedule(now);
  }

  private async createFriendRoom(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.headers.get(INTERNAL_HEADER) !== "worker-api") {
      return json({ error: { code: "forbidden" } }, 403);
    }
    const body = await safeJson(request);
    const hostUserId = stringField(body, "userId", 255);
    const hostSessionId = stringField(body, "sessionId", 255);
    const duration = body.turnDurationMs;
    if (duration !== 15_000 && duration !== 30_000 && duration !== 60_000) {
      return json({ error: { code: "invalid_turn_duration" } }, 400);
    }
    const authoritative = await this.authoritativePlayer(hostUserId, "casual");
    if (authoritative.hasActiveMatch || this.core.queuedEntry(hostUserId)) {
      return json({ error: { code: "player_busy" } }, 409);
    }
    for (const room of this.friendRooms.values()) {
      if (room.hostUserId === hostUserId && room.expiresAt > this.now()) {
        return json({ roomCode: room.code, expiresAt: room.expiresAt, turnDurationMs: room.turnDurationMs });
      }
    }
    let code = "";
    for (let attempt = 0; attempt < 16; attempt += 1) {
      code = this.generateRoomCode();
      if (!this.friendRooms.has(code)) break;
    }
    if (!code || this.friendRooms.has(code)) {
      return json({ error: { code: "room_code_unavailable" } }, 503);
    }
    const createdAt = this.now();
    const room: PendingFriendRoom = {
      code,
      hostUserId,
      hostSessionId,
      turnDurationMs: duration,
      createdAt,
      expiresAt: createdAt + FRIEND_ROOM_TTL_MS,
    };
    this.friendRooms.set(code, room);
    await this.persistAndSchedule(createdAt);
    return json({ roomCode: code, expiresAt: room.expiresAt, turnDurationMs: duration }, 201);
  }

  private async joinFriendRoom(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.headers.get(INTERNAL_HEADER) !== "worker-api") {
      return json({ error: { code: "forbidden" } }, 403);
    }
    const body = await safeJson(request);
    const guestUserId = stringField(body, "userId", 255);
    const guestSessionId = stringField(body, "sessionId", 255);
    const roomCode = stringField(body, "roomCode", 6).toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{6}$/.test(roomCode)) {
      return json({ error: { code: "invalid_room_code" } }, 400);
    }
    this.pruneFriendRooms(this.now());
    const room = this.friendRooms.get(roomCode);
    if (!room) return json({ error: { code: "room_not_found" } }, 404);
    if (room.hostUserId === guestUserId) return json({ error: { code: "cannot_join_own_room" } }, 409);
    const [host, guest] = await Promise.all([
      this.authoritativePlayer(room.hostUserId, "casual"),
      this.authoritativePlayer(guestUserId, "casual"),
    ]);
    if (host.hasActiveMatch || guest.hasActiveMatch || this.core.queuedEntry(guestUserId)) {
      return json({ error: { code: "player_busy" } }, 409);
    }
    const canPair = await this.canPair(
      {
        userId: room.hostUserId,
        sessionId: room.hostSessionId,
        connectionId: `friend-${room.code}-host`,
        mode: "casual",
        elo: host.rating,
        joinedAt: room.createdAt,
        expiresAt: room.expiresAt,
      },
      {
        userId: guestUserId,
        sessionId: guestSessionId,
        connectionId: `friend-${room.code}-guest`,
        mode: "casual",
        elo: guest.rating,
        joinedAt: this.now(),
        expiresAt: room.expiresAt,
      },
    );
    if (!canPair) return json({ error: { code: "blocked_relationship" } }, 403);

    const match = await this.createFriendMatch(room, guestUserId, guestSessionId, this.now());
    if (!match) return json({ error: { code: "match_create_failed" } }, 503);
    this.friendRooms.delete(room.code);
    this.removeInvitesForRoom(room.code);
    await this.persistAndSchedule(this.now());
    return json({ matchId: match.matchId, color: match.guestColor });
  }

  private async createFriendMatch(
    room: PendingFriendRoom,
    guestUserId: string,
    guestSessionId: string,
    now: number,
  ): Promise<{ matchId: string; guestColor: "black" | "white" } | null> {
    const matchId = this.randomUUID();
    const hostIsBlack = this.randomColor();
    const blackUserId = hostIsBlack ? room.hostUserId : guestUserId;
    const whiteUserId = hostIsBlack ? guestUserId : room.hostUserId;
    const confirmBy = now + CONFIRM_WINDOW_MS;
    try {
      const inserted = await this.env.DB.prepare(
        `INSERT INTO matches
          (id, match_key, mode, room_code, turn_duration_ms,
           black_user_id, white_user_id, status, created_at)
         VALUES (?, ?, 'friend', ?, ?, ?, ?, 'waiting', ?)`,
      )
        .bind(
          matchId,
          matchId.toLowerCase(),
          room.code,
          room.turnDurationMs,
          blackUserId,
          whiteUserId,
          now,
        )
        .run();
      ensureSuccess(inserted);
      const stub = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(matchId));
      const response = await stub.fetch("https://game-room.internal/internal/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_HEADER]: "matchmaker" },
        body: JSON.stringify({
          matchId,
          mode: "friend",
          createdAt: now,
          confirmBy,
          turnDurationMs: room.turnDurationMs,
          players: {
            black: { userId: blackUserId },
            white: { userId: whiteUserId },
          },
        }),
      });
      if (!response.ok) throw new Error("GameRoom create failed");
      this.core.markMatch([blackUserId, whiteUserId], matchId);
      this.sendToUser(blackUserId, "match.found", { matchId, confirmBy, color: "black" });
      this.sendToUser(whiteUserId, "match.found", { matchId, confirmBy, color: "white" });
      return { matchId, guestColor: guestUserId === blackUserId ? "black" : "white" };
    } catch {
      await this.env.DB.prepare("DELETE FROM matches WHERE id = ? AND status = 'waiting'")
        .bind(matchId)
        .run();
      return null;
    }
  }

  private generateRoomCode(): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
  }

  private pruneFriendRooms(now: number): void {
    for (const [code, room] of this.friendRooms) {
      if (room.expiresAt <= now) {
        this.friendRooms.delete(code);
        this.removeInvitesForRoom(code);
        this.sendToUser(room.hostUserId, "command.reject", { code: "friend_room_expired" });
      }
    }
  }

  private pruneFriendInvites(now: number): void {
    for (const [inviteId, invite] of this.friendInvites) {
      if (invite.expiresAt <= now || !this.friendRooms.has(invite.roomCode)) {
        this.friendInvites.delete(inviteId);
      }
    }
  }

  private removeInvitesForRoom(roomCode: string): void {
    for (const [inviteId, invite] of this.friendInvites) {
      if (invite.roomCode === roomCode) this.friendInvites.delete(inviteId);
    }
  }

  async webSocketMessage(socket: HibernatingWebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ready;
    const attachment = attachmentOf(socket);
    let command: CommandEnvelope | null = null;
    try {
      command = parseCommand(message);
      if (command.type === "queue.join") {
        const mode = command.payload.mode;
        if (mode !== "ranked" && mode !== "casual") {
          throw new MatchmakerError("invalid_queue_entry", "mode must be ranked or casual");
        }
        const authoritative = await this.authoritativePlayer(attachment.userId, mode);
        const result = await this.core.join(
          {
            userId: attachment.userId,
            sessionId: attachment.sessionId,
            connectionId: attachment.connectionId,
            mode,
            authoritativeElo: authoritative.rating,
            hasActiveMatch: authoritative.hasActiveMatch,
            now: this.now(),
          },
          (first, second) => this.canPair(first, second),
        );
        this.notifyExpired(result.expired);
        await this.createMatches(result.matches, this.now());
        const queued = this.core.queuedEntry(attachment.userId);
        if (queued) this.sendQueueStatus(queued, this.now());
        await this.persistAndSchedule(this.now());
        this.send(socket, "command.ack", { commandId: command.commandId, revision: 0 });
        return;
      }
      if (command.type === "queue.leave") {
        const result = this.core.leave(
          attachment.userId,
          attachment.connectionId,
          this.now(),
        );
        this.notifyExpired(result.expired);
        await this.persistAndSchedule(this.now());
        this.send(socket, "command.ack", { commandId: command.commandId, revision: 0 });
        return;
      }
      if (command.type === "friend.invite") {
        await this.handleFriendInvite(socket, attachment, command);
        return;
      }
      if (command.type === "friend.invite.decline") {
        await this.handleFriendInviteDecline(socket, attachment, command);
        return;
      }
      if (command.type === "presence.query") {
        await this.handlePresenceQuery(socket, attachment, command);
        return;
      }
      this.send(socket, "pong", {
        clientNow: Number(command.payload.clientNow) || 0,
        serverNow: this.now(),
      });
    } catch (error) {
      const code =
        error instanceof MatchmakerError || error instanceof MatchmakerCommandError
          ? error.code
          : "invalid_protocol_message";
      this.send(socket, "command.reject", {
        commandId: command?.commandId ?? "server_command",
        code,
        message: error instanceof Error ? error.message : "Command rejected.",
        ...(error instanceof MatchmakerError && error.details ? error.details : {}),
      });
    }
  }

  private async handleFriendInvite(
    socket: HibernatingWebSocket,
    attachment: SocketAttachment,
    command: CommandEnvelope,
  ): Promise<void> {
    const now = this.now();
    this.pruneFriendRooms(now);
    this.pruneFriendInvites(now);
    const targetPlayerId = requiredPlayerId(command.payload.playerId);
    const roomCode = requiredRoomCode(command.payload.roomCode);
    const turnDurationMs = requiredFriendTurnDuration(command.payload.turnDurationMs);
    const room = this.friendRooms.get(roomCode);
    if (
      !room ||
      room.hostUserId !== attachment.userId ||
      room.expiresAt <= now ||
      room.turnDurationMs !== turnDurationMs
    ) {
      throw new MatchmakerCommandError(
        "friend_room_not_owned",
        "The room code is not an active room owned by this player.",
      );
    }

    const [target, sender] = await Promise.all([
      this.env.DB.prepare(
        `SELECT user_id, player_id, display_name, avatar_url, status
           FROM profiles WHERE player_id = ?`,
      )
        .bind(targetPlayerId)
        .first<{
          user_id: string;
          player_id: string;
          display_name: string;
          avatar_url: string | null;
          status: string;
        }>(),
      this.env.DB.prepare(
        `SELECT user_id, player_id, display_name, avatar_url, status
           FROM profiles WHERE user_id = ?`,
      )
        .bind(attachment.userId)
        .first<{
          user_id: string;
          player_id: string;
          display_name: string;
          avatar_url: string | null;
          status: string;
        }>(),
    ]);
    if (!target || target.status !== "active") {
      throw new MatchmakerCommandError("player_not_found", "The invited player does not exist.");
    }
    if (!sender || sender.status !== "active") {
      throw new MatchmakerCommandError("profile_unavailable", "An active profile is required.");
    }
    if (target.user_id === attachment.userId) {
      throw new MatchmakerCommandError("cannot_invite_self", "A player cannot invite themselves.");
    }

    const [userLowId, userHighId] =
      attachment.userId < target.user_id
        ? [attachment.userId, target.user_id]
        : [target.user_id, attachment.userId];
    const relationship = await this.env.DB.prepare(
      `SELECT
         EXISTS(
           SELECT 1 FROM friendships
            WHERE user_low_id = ? AND user_high_id = ?
         ) AS are_friends,
         EXISTS(
           SELECT 1 FROM blocks
            WHERE (blocker_user_id = ? AND blocked_user_id = ?)
               OR (blocker_user_id = ? AND blocked_user_id = ?)
         ) AS is_blocked`,
    )
      .bind(
        userLowId,
        userHighId,
        attachment.userId,
        target.user_id,
        target.user_id,
        attachment.userId,
      )
      .first<{ are_friends: number; is_blocked: number }>();
    if (relationship?.are_friends !== 1 || relationship.is_blocked === 1) {
      throw new MatchmakerCommandError(
        "friend_invite_forbidden",
        "Invites require an unblocked friendship.",
      );
    }
    if (this.state.getWebSockets(userTag(target.user_id)).length === 0) {
      throw new MatchmakerCommandError("friend_offline", "The invited friend is not online.");
    }

    for (const [inviteId, invite] of this.friendInvites) {
      if (
        invite.fromUserId === attachment.userId &&
        invite.toUserId === target.user_id &&
        invite.roomCode === roomCode
      ) {
        this.friendInvites.delete(inviteId);
      }
    }
    const inviteId = this.randomUUID();
    const invite: PendingFriendInvite = {
      inviteId,
      fromUserId: attachment.userId,
      fromPlayerId: sender.player_id,
      toUserId: target.user_id,
      toPlayerId: target.player_id,
      roomCode,
      turnDurationMs,
      createdAt: now,
      expiresAt: room.expiresAt,
    };
    this.friendInvites.set(inviteId, invite);
    await this.persistAndSchedule(now);
    this.sendToUser(target.user_id, "friend.invite.received", {
      inviteId,
      roomCode,
      turnDurationMs,
      from: {
        playerId: sender.player_id,
        displayName: sender.display_name,
        avatarUrl: normalizeClerkAvatarUrl(sender.avatar_url),
      },
    });
    this.send(socket, "command.ack", { commandId: command.commandId, revision: 0 });
  }

  private async handleFriendInviteDecline(
    socket: HibernatingWebSocket,
    attachment: SocketAttachment,
    command: CommandEnvelope,
  ): Promise<void> {
    const now = this.now();
    this.pruneFriendInvites(now);
    const inviteId = requiredOpaqueId(command.payload.inviteId, "inviteId");
    const invite = this.friendInvites.get(inviteId);
    if (!invite || invite.toUserId !== attachment.userId || invite.expiresAt <= now) {
      throw new MatchmakerCommandError("friend_invite_not_found", "The invitation is unavailable.");
    }
    this.friendInvites.delete(inviteId);
    await this.persistAndSchedule(now);
    this.sendToUser(invite.fromUserId, "friend.invite.declined", {
      inviteId,
      byPlayerId: invite.toPlayerId,
    });
    this.send(socket, "command.ack", { commandId: command.commandId, revision: 0 });
  }

  private async handlePresenceQuery(
    socket: HibernatingWebSocket,
    attachment: SocketAttachment,
    command: CommandEnvelope,
  ): Promise<void> {
    const playerIds = requiredPlayerIds(command.payload.playerIds);
    if (playerIds.length === 0) {
      this.send(socket, "presence.snapshot", { players: [] });
      this.send(socket, "command.ack", { commandId: command.commandId, revision: 0 });
      return;
    }
    const placeholders = playerIds.map(() => "?").join(", ");
    const result = await this.env.DB.prepare(
      `SELECT p.user_id, p.player_id
         FROM profiles p
        WHERE p.status = 'active'
          AND p.player_id IN (${placeholders})
          AND (
            p.user_id = ?
            OR EXISTS(
              SELECT 1 FROM friendships f
               WHERE (f.user_low_id = ? AND f.user_high_id = p.user_id)
                  OR (f.user_high_id = ? AND f.user_low_id = p.user_id)
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM blocks b
             WHERE (b.blocker_user_id = ? AND b.blocked_user_id = p.user_id)
                OR (b.blocker_user_id = p.user_id AND b.blocked_user_id = ?)
          )`,
    )
      .bind(
        ...playerIds,
        attachment.userId,
        attachment.userId,
        attachment.userId,
        attachment.userId,
        attachment.userId,
      )
      .all<{ user_id: string; player_id: string }>();
    ensureSuccess(result);
    const profiles = new Map((result.results ?? []).map((profile) => [profile.player_id, profile]));
    const activeUsers = new Set(
      this.core.snapshot(this.now()).activeMatches.map((match) => match.userId),
    );
    const players = playerIds.map((id) => {
      const profile = profiles.get(id);
      const status = !profile
        ? "offline"
        : activeUsers.has(profile.user_id)
          ? "playing"
          : this.state.getWebSockets(userTag(profile.user_id)).length > 0
            ? "online"
            : "offline";
      return { playerId: id, status };
    });
    this.send(socket, "presence.snapshot", { players });
    this.send(socket, "command.ack", { commandId: command.commandId, revision: 0 });
  }

  async webSocketClose(socket: HibernatingWebSocket): Promise<void> {
    await this.removeSocketQueue(socket);
  }

  async webSocketError(socket: HibernatingWebSocket): Promise<void> {
    await this.removeSocketQueue(socket);
  }

  private async connect(request: Request): Promise<Response> {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json(
        { error: { code: "websocket_upgrade_required", message: "WebSocket required." } },
        426,
      );
    }
    const ticket = request.headers.get("X-Yijing-Realtime-Ticket") ?? "";
    let claims: RealtimeTicketClaims;
    try {
      claims = await this.consumeTicket(ticket);
      if (
        (claims.purpose !== "lobby" && claims.purpose !== "queue") ||
        claims.target !== "matchmaker:global"
      ) {
        throw new Error("Ticket scope does not target the matchmaker.");
      }
    } catch {
      return json({ error: { code: "invalid_ticket", message: "Realtime ticket is invalid." } }, 401);
    }

    if (this.state.getWebSockets(userTag(claims.userId)).length > 0) {
      return json(
        { error: { code: "multiple_tabs", message: "Another realtime tab is already connected." } },
        409,
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1] as unknown as HibernatingWebSocket;
    const attachment: SocketAttachment = {
      version: 1,
      userId: claims.userId,
      sessionId: claims.sessionId,
      connectionId: this.randomUUID(),
      purpose: claims.purpose,
    };
    server.serializeAttachment(attachment);
    this.state.acceptWebSocket(server, [userTag(claims.userId)]);
    this.send(server, "connection.ready", {
      userId: claims.userId,
      purpose: claims.purpose,
    });
    const queued = this.core.queuedEntry(claims.userId);
    if (queued) this.sendQueueStatus(queued, this.now());
    return new Response(null, { status: 101, webSocket: client } as WebSocketResponseInit);
  }

  private async setCooldown(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.headers.get(INTERNAL_HEADER) !== "game-room") {
      return json({ error: { code: "forbidden", message: "Internal access required." } }, 403);
    }
    const body = await safeJson(request);
    const userId = stringField(body, "userId", 255);
    const level = cooldownLevel(body.level);
    if (!level) {
      return json({ error: { code: "invalid_input", message: "Invalid cooldown level." } }, 400);
    }
    const cooldown = this.core.applyCooldown(userId, level, this.now());
    this.sendToUser(userId, "command.reject", {
      code: "queue_cooldown",
      retryAt: cooldown.until,
    });
    await this.persistAndSchedule(this.now());
    return json({ cooldown });
  }

  private async releaseMatch(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.headers.get(INTERNAL_HEADER) !== "game-room") {
      return json({ error: { code: "forbidden", message: "Internal access required." } }, 403);
    }
    const body = await safeJson(request);
    const matchId = stringField(body, "matchId", 96);
    this.core.releaseMatch(matchId);
    await this.persistAndSchedule(this.now());
    return json({ released: true });
  }

  private async activateMatch(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.headers.get(INTERNAL_HEADER) !== "game-room") {
      return json({ error: { code: "forbidden", message: "Internal access required." } }, 403);
    }
    const body = await safeJson(request);
    const matchId = stringField(body, "matchId", 96);
    const startedAt = typeof body.startedAt === "number" ? body.startedAt : this.now();
    const result = await this.env.DB.prepare(
      `UPDATE matches
          SET status = 'active', started_at = COALESCE(started_at, ?)
        WHERE id = ? AND status = 'waiting'`,
    )
      .bind(startedAt, matchId)
      .run();
    ensureSuccess(result);
    return json({ activated: true });
  }

  private async settleMatch(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.headers.get(INTERNAL_HEADER) !== "game-room") {
      return json({ error: { code: "forbidden", message: "Internal access required." } }, 403);
    }
    let settlement: RoomSettlement;
    try {
      settlement = (await request.json()) as RoomSettlement;
      if (
        !settlement ||
        typeof settlement.matchId !== "string" ||
        (settlement.status !== "finished" && settlement.status !== "cancelled") ||
        typeof settlement.players?.blackUserId !== "string" ||
        typeof settlement.players?.whiteUserId !== "string" ||
        !Array.isArray(settlement.moveLog) ||
        typeof settlement.finishedAt !== "number"
      ) {
        throw new Error("Invalid settlement");
      }
    } catch {
      return json({ error: { code: "invalid_settlement" } }, 400);
    }

    if (settlement.status === "cancelled") {
      const result = await this.env.DB.prepare(
        `UPDATE matches
            SET status = 'aborted', result = 'aborted', winner_user_id = NULL,
                termination_reason = 'confirmation-expired',
                started_at = COALESCE(started_at, created_at), finished_at = ?
          WHERE id = ? AND black_user_id = ? AND white_user_id = ?
            AND status IN ('waiting', 'active')`,
      )
        .bind(
          settlement.finishedAt,
          settlement.matchId,
          settlement.players.blackUserId,
          settlement.players.whiteUserId,
        )
        .run();
      ensureSuccess(result);
      const settledNow = (result.meta?.changes ?? 0) === 1;
      if (settledNow) {
        const confirmations = settlement.confirmations ?? { black: false, white: false };
        for (const [userId, confirmed] of [
          [settlement.players.blackUserId, confirmations.black],
          [settlement.players.whiteUserId, confirmations.white],
        ] as const) {
          if (!confirmed) {
            const cooldown = this.core.applyProgressiveCooldown(userId, this.now());
            this.sendToUser(userId, "command.reject", {
              code: "queue_cooldown",
              retryAt: cooldown.until,
            });
          }
        }
      }
      this.core.releaseMatch(settlement.matchId);
      await this.persistAndSchedule(this.now());
      return json({ settled: true, cancelled: true, alreadySettled: !settledNow });
    }

    const winner = settlement.result.winner;
    const result = winner === "black" ? "black_win" : winner === "white" ? "white_win" : "draw";
    const outcome = await settleGame(this.env.DB, {
      matchId: settlement.matchId,
      mode: settlement.mode,
      blackUserId: settlement.players.blackUserId,
      whiteUserId: settlement.players.whiteUserId,
      result,
      blackScore: settlement.result.black,
      whiteScore: settlement.result.white,
      moveLog: settlement.moveLog,
      finalPosition: {
        blackMask: settlement.blackMask,
        whiteMask: settlement.whiteMask,
        turn: settlement.turn,
      },
      terminationReason: settlement.result.reason,
      finishedAt: settlement.finishedAt,
    });
    this.core.releaseMatch(settlement.matchId);
    this.core.clearCooldownFailures(settlement.players.blackUserId);
    this.core.clearCooldownFailures(settlement.players.whiteUserId);
    if (outcome.ratings) {
      this.sendToUser(outcome.ratings.black.userId, "rating.changed", {
        matchId: settlement.matchId,
        before: outcome.ratings.black.before,
        after: outcome.ratings.black.after,
        delta: outcome.ratings.black.delta,
      });
      this.sendToUser(outcome.ratings.white.userId, "rating.changed", {
        matchId: settlement.matchId,
        before: outcome.ratings.white.before,
        after: outcome.ratings.white.after,
        delta: outcome.ratings.white.delta,
      });
    }
    await this.persistAndSchedule(this.now());
    return json({ settled: true, alreadySettled: outcome.alreadySettled, ratings: outcome.ratings });
  }

  private async authoritativePlayer(userId: string, mode: QueueMode) {
    const profile = await this.env.DB.prepare(
      `SELECT p.status, COALESCE(s.rating, 1200) AS rating
         FROM profiles p
         LEFT JOIN player_mode_stats s ON s.user_id = p.user_id AND s.mode = ?
        WHERE p.user_id = ?`,
    )
      .bind(mode, userId)
      .first<{ status: string; rating: number }>();
    if (!profile || profile.status !== "active") {
      throw new MatchmakerError("invalid_queue_entry", "Active profile required.");
    }
    const active = await this.env.DB.prepare(
      `SELECT 1 AS active FROM matches
        WHERE (black_user_id = ? OR white_user_id = ?)
          AND status IN ('waiting', 'active')
        LIMIT 1`,
    )
      .bind(userId, userId)
      .first<{ active: number }>();
    return {
      rating: Math.max(0, Math.min(5000, Number(profile.rating) || 1200)),
      hasActiveMatch: active?.active === 1,
    };
  }

  private async canPair(first: QueueEntry, second: QueueEntry): Promise<boolean> {
    const blocked = await this.env.DB.prepare(
      `SELECT 1 AS blocked FROM blocks
        WHERE (blocker_user_id = ? AND blocked_user_id = ?)
           OR (blocker_user_id = ? AND blocked_user_id = ?)
        LIMIT 1`,
    )
      .bind(first.userId, second.userId, second.userId, first.userId)
      .first<{ blocked: number }>();
    return blocked === null;
  }

  private async createMatches(pairs: MatchPair[], now: number): Promise<void> {
    for (const pair of pairs) {
      const matchId = this.randomUUID();
      const firstIsBlack = this.randomColor();
      const black = firstIsBlack ? pair.first : pair.second;
      const white = firstIsBlack ? pair.second : pair.first;
      const confirmBy = now + CONFIRM_WINDOW_MS;
      const turnDurationMs = pair.first.mode === "ranked" ? 15_000 : 30_000;
      try {
        const inserted = await this.env.DB.prepare(
          `INSERT INTO matches
            (id, match_key, mode, turn_duration_ms, black_user_id, white_user_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)`,
        )
          .bind(
            matchId,
            matchId.toLowerCase(),
            pair.first.mode,
            turnDurationMs,
            black.userId,
            white.userId,
            now,
          )
          .run();
        ensureSuccess(inserted);

        const stub = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(matchId));
        const response = await stub.fetch("https://game-room.internal/internal/create", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [INTERNAL_HEADER]: "matchmaker",
          },
          body: JSON.stringify({
            matchId,
            mode: pair.first.mode,
            createdAt: now,
            confirmBy,
            turnDurationMs,
            players: {
              black: { userId: black.userId, sessionId: black.sessionId },
              white: { userId: white.userId, sessionId: white.sessionId },
            },
          }),
        });
        if (!response.ok) throw new Error(`GameRoom create failed with ${response.status}`);
        this.core.markMatch([black.userId, white.userId], matchId);
        this.sendToUser(black.userId, "match.found", {
          matchId,
          confirmBy,
          color: "black",
        });
        this.sendToUser(white.userId, "match.found", {
          matchId,
          confirmBy,
          color: "white",
        });
      } catch {
        try {
          await this.env.DB.prepare("DELETE FROM matches WHERE id = ? AND status = 'waiting'")
            .bind(matchId)
            .run();
        } catch {
          // Preserve matchmaking availability even if best-effort row cleanup fails.
        }
        this.core.restorePair(pair, matchId, now);
        this.sendToUser(pair.first.userId, "command.reject", { code: "match_create_failed" });
        this.sendToUser(pair.second.userId, "command.reject", { code: "match_create_failed" });
      }
    }
  }

  private notifyExpired(entries: QueueEntry[]): void {
    for (const entry of entries) {
      this.sendToUser(entry.userId, "command.reject", { code: "queue_expired" });
    }
  }

  private sendQueueStatus(entry: QueueEntry, now: number): void {
    this.sendToUser(entry.userId, "queue.status", {
      mode: entry.mode,
      queuedAt: entry.joinedAt,
      searchRange: this.core.searchRange(entry.userId, now) ?? 0,
    });
  }

  private sendToUser(userId: string, type: string, payload: Record<string, unknown>): number {
    let delivered = 0;
    for (const socket of this.state.getWebSockets(userTag(userId))) {
      this.send(socket, type, payload);
      delivered += 1;
    }
    return delivered;
  }

  private send(socket: HibernatingWebSocket, type: string, payload: Record<string, unknown>): void {
    try {
      socket.send(
        JSON.stringify({
          v: 1,
          type,
          eventId: this.randomUUID(),
          sentAt: this.now(),
          payload,
        }),
      );
    } catch {
      // A dead hibernated socket will be removed by the runtime close/error callback.
    }
  }

  private async removeSocketQueue(socket: HibernatingWebSocket): Promise<void> {
    await this.ready;
    try {
      const attachment = attachmentOf(socket);
      this.core.leave(attachment.userId, attachment.connectionId, this.now());
      await this.persistAndSchedule(this.now());
    } catch {
      // Invalid/missing attachments cannot own queue entries.
    }
  }

  private async persistAndSchedule(now: number): Promise<void> {
    await this.state.storage.put(SNAPSHOT_KEY, this.core.snapshot(now));
    await this.state.storage.put(FRIEND_ROOMS_KEY, [...this.friendRooms.values()]);
    await this.state.storage.put(FRIEND_INVITES_KEY, [...this.friendInvites.values()]);
    const queueAlarm = this.core.nextAlarmAt(now);
    const roomAlarm = [...this.friendRooms.values()].reduce<number | null>(
      (nearest, room) => (nearest === null ? room.expiresAt : Math.min(nearest, room.expiresAt)),
      null,
    );
    const inviteAlarm = [...this.friendInvites.values()].reduce<number | null>(
      (nearest, invite) =>
        nearest === null ? invite.expiresAt : Math.min(nearest, invite.expiresAt),
      null,
    );
    const friendAlarm =
      roomAlarm === null
        ? inviteAlarm
        : inviteAlarm === null
          ? roomAlarm
          : Math.min(roomAlarm, inviteAlarm);
    const alarmAt =
      queueAlarm === null
        ? friendAlarm
        : friendAlarm === null
          ? queueAlarm
          : Math.min(queueAlarm, friendAlarm);
    if (alarmAt === null) {
      await this.state.storage.deleteAlarm();
    } else {
      await this.state.storage.setAlarm(alarmAt);
    }
  }
}

export class SqlTicketNonceStore implements TicketNonceStore {
  private tableReady: Promise<void> | null = null;

  constructor(
    private readonly db: D1DatabaseLike,
    private readonly now: () => number = Date.now,
  ) {}

  async consumeOnce(nonce: string, expiresAt: number): Promise<boolean> {
    await this.ensureTable();
    const nowSeconds = Math.floor(this.now() / 1000);
    const results = await this.db.batch([
      this.statement("DELETE FROM realtime_ticket_nonces WHERE expires_at <= ?", nowSeconds),
      this.statement(
        `INSERT INTO realtime_ticket_nonces (nonce, expires_at, consumed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(nonce) DO NOTHING`,
        nonce,
        expiresAt,
        nowSeconds,
      ),
    ]);
    return (results[1]?.meta?.changes ?? 0) === 1;
  }

  private async ensureTable(): Promise<void> {
    this.tableReady ??= this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS realtime_ticket_nonces (
          nonce TEXT PRIMARY KEY NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at INTEGER NOT NULL
        )`,
      )
      .run()
      .then((result) => {
        ensureSuccess(result);
      });
    return this.tableReady;
  }

  private statement(sql: string, ...values: unknown[]): D1PreparedStatementLike {
    return this.db.prepare(sql).bind(...values);
  }
}

/** Production nonce consumption lives in the singleton DO's own SQLite store. */
export class DurableObjectTicketNonceStore implements TicketNonceStore {
  private tableReady = false;

  constructor(
    private readonly storage: DurableObjectStorageRuntime,
    private readonly now: () => number = Date.now,
  ) {}

  async consumeOnce(nonce: string, expiresAt: number): Promise<boolean> {
    if (this.storage.sql) {
      const execute = () => {
        if (!this.tableReady) {
          this.storage.sql!.exec(
            `CREATE TABLE IF NOT EXISTS consumed_realtime_tickets (
              nonce TEXT PRIMARY KEY NOT NULL,
              expires_at INTEGER NOT NULL
            )`,
          );
          this.tableReady = true;
        }
        this.storage.sql!.exec(
          "DELETE FROM consumed_realtime_tickets WHERE expires_at <= ?",
          Math.floor(this.now() / 1000),
        );
        const inserted = this.storage.sql!.exec(
          `INSERT INTO consumed_realtime_tickets (nonce, expires_at)
           VALUES (?, ?) ON CONFLICT(nonce) DO NOTHING`,
          nonce,
          expiresAt,
        );
        return inserted.rowsWritten === 1;
      };
      return this.storage.transactionSync ? this.storage.transactionSync(execute) : execute();
    }

    // Test/runtime fallback. Durable Object storage input gates serialize this get/put pair.
    const key = `ticket-nonce:${nonce}`;
    const existing = await this.storage.get<number>(key);
    if (existing !== undefined) return false;
    await this.storage.put(key, expiresAt);
    return true;
  }
}

function parseCommand(message: string | ArrayBuffer): CommandEnvelope {
  if (typeof message !== "string" || message.length > 16_384) {
    throw new Error("Text command required.");
  }
  const value: unknown = JSON.parse(message);
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.payload)) {
    throw new Error("Invalid command envelope.");
  }
  if (
    value.type !== "queue.join" &&
    value.type !== "queue.leave" &&
    value.type !== "friend.invite" &&
    value.type !== "friend.invite.decline" &&
    value.type !== "presence.query" &&
    value.type !== "ping"
  ) {
    throw new Error("Unsupported matchmaker command.");
  }
  if (typeof value.commandId !== "string" || !/^[A-Za-z0-9_-]{8,96}$/.test(value.commandId)) {
    throw new Error("Invalid commandId.");
  }
  return {
    commandId: value.commandId,
    type: value.type,
    payload: value.payload,
  };
}

function requiredOpaqueId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,96}$/.test(value)) {
    throw new MatchmakerCommandError("invalid_protocol_message", `Invalid ${label}.`);
  }
  return value;
}

function requiredPlayerId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z0-9]{8}$/.test(value)) {
    throw new MatchmakerCommandError("invalid_player_id", "Invalid playerId.");
  }
  return value;
}

function requiredRoomCode(value: unknown): string {
  if (typeof value !== "string" || !/^[A-HJ-NP-Z2-9]{6}$/.test(value)) {
    throw new MatchmakerCommandError("invalid_room_code", "Invalid roomCode.");
  }
  return value;
}

function requiredFriendTurnDuration(value: unknown): 15_000 | 30_000 | 60_000 {
  if (value !== 15_000 && value !== 30_000 && value !== 60_000) {
    throw new MatchmakerCommandError("invalid_turn_duration", "Invalid turnDurationMs.");
  }
  return value;
}

function requiredPlayerIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) {
    throw new MatchmakerCommandError(
      "invalid_presence_query",
      "playerIds must contain at most 50 entries.",
    );
  }
  return [...new Set(value.map((id) => requiredPlayerId(id)))];
}

function attachmentOf(socket: HibernatingWebSocket): SocketAttachment {
  const attachment = socket.deserializeAttachment();
  if (
    !isRecord(attachment) ||
    attachment.version !== 1 ||
    typeof attachment.userId !== "string" ||
    typeof attachment.sessionId !== "string" ||
    typeof attachment.connectionId !== "string" ||
    (attachment.purpose !== "lobby" && attachment.purpose !== "queue")
  ) {
    throw new Error("Invalid WebSocket attachment.");
  }
  return attachment as unknown as SocketAttachment;
}

async function safeJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function stringField(value: Record<string, unknown>, key: string, max: number): string {
  const field = value[key];
  if (typeof field !== "string" || field.length < 3 || field.length > max) {
    throw new Error(`Invalid ${key}.`);
  }
  return field;
}

function userTag(userId: string): string {
  return `${USER_TAG_PREFIX}${userId}`;
}

function cooldownLevel(value: unknown): CooldownLevel | null {
  if (value === "short" || value === 1) return "short";
  if (value === "medium" || value === 2) return "medium";
  if (value === "long" || value === 3) return "long";
  return null;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", "content-type": "application/json" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ensureSuccess(result: D1ResultLike<unknown>): void {
  if (!result.success) throw new Error(result.error || "D1 statement failed");
}
