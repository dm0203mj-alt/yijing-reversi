import { parseClientCommand, ProtocolValidationError } from "../../../lib/online/protocol";
import { ONLINE_PROTOCOL_VERSION, type ClientCommand } from "../../../lib/online/types";

import { normalizeClerkAvatarUrl } from "./avatar";
import type { GameRoomDurableObjectContext, HibernatableWebSocket } from "./do-runtime";
import type { CloudflareResponseInit, Env } from "./env";
import {
  advanceGameRoomClock,
  createGameRoomState,
  createOnlineGameSnapshot,
  handleGameRoomCommand,
  markRoomSettlementCompleted,
  nextGameRoomAlarm,
  pendingRoomSettlement,
  setRoomPlayerConnection,
  type CreateGameRoomInput,
  type GameRoomCommand,
  type GameRoomState,
  type RoomCommandResponse,
  type RoomSettlement,
} from "./game-room-core";
import { consumeRealtimeTicket, type TicketNonceStore } from "./ticket";
import { realtimeTargetFor } from "./validation";

interface GameSocketAttachment {
  v: 1;
  userId: string;
  sessionId: string;
  color: "black" | "white";
  lastRevision: number;
  rateLimits?: GameSocketRateLimits;
}

interface SocketRateBucket {
  tokens: number;
  updatedAt: number;
}

interface GameSocketRateLimits {
  commands: SocketRateBucket;
  ping: SocketRateBucket;
  resume: SocketRateBucket;
}

export interface GameRoomDependencies {
  now?: () => number;
  random?: () => number;
  eventId?: () => string;
  onSettlement?: (settlement: RoomSettlement) => Promise<void>;
}

interface PersistedStateRow {
  state_json: string;
}

interface ChatRateRow {
  tokens: number;
  updated_at: number;
}

const ALLOWED_EMOTES = new Set(["妙", "稳", "思", "承让", "好棋", "再来一局"]);
const CHAT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const INTERNAL_HEADER = "X-Yijing-Internal";
export const GAME_ROOM_MAX_MESSAGE_BYTES = 16 * 1024;

const SOCKET_RATE_LIMITS = {
  commands: { capacity: 24, refillPerSecond: 12 },
  ping: { capacity: 4, refillPerSecond: 1 },
  resume: { capacity: 2, refillPerSecond: 0.25 },
} as const;

interface RoomProfileRow {
  user_id: string;
  player_id: string;
  display_name: string;
  avatar_url: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAttachment(webSocket: HibernatableWebSocket): GameSocketAttachment | null {
  const value = webSocket.deserializeAttachment();
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.userId !== "string" ||
    typeof value.sessionId !== "string" ||
    (value.color !== "black" && value.color !== "white") ||
    !Number.isSafeInteger(value.lastRevision)
  ) {
    return null;
  }
  return value as unknown as GameSocketAttachment;
}

function freshSocketRateLimits(now: number): GameSocketRateLimits {
  return {
    commands: { tokens: SOCKET_RATE_LIMITS.commands.capacity, updatedAt: now },
    ping: { tokens: SOCKET_RATE_LIMITS.ping.capacity, updatedAt: now },
    resume: { tokens: SOCKET_RATE_LIMITS.resume.capacity, updatedAt: now },
  };
}

function validRateBucket(value: unknown): value is SocketRateBucket {
  return (
    isRecord(value) &&
    typeof value.tokens === "number" &&
    Number.isFinite(value.tokens) &&
    value.tokens >= 0 &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    value.updatedAt >= 0
  );
}

function socketRateLimits(value: unknown, now: number): GameSocketRateLimits {
  if (
    !isRecord(value) ||
    !validRateBucket(value.commands) ||
    !validRateBucket(value.ping) ||
    !validRateBucket(value.resume)
  ) {
    return freshSocketRateLimits(now);
  }
  return value as unknown as GameSocketRateLimits;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

export class GameRoomDO {
  private room: GameRoomState | null;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly eventId: () => string;
  private readonly onSettlement: (settlement: RoomSettlement) => Promise<void>;

  constructor(
    private readonly context: GameRoomDurableObjectContext,
    private readonly env: Env,
    private readonly dependencies: GameRoomDependencies = {},
  ) {
    this.now = dependencies.now ?? Date.now;
    this.random = dependencies.random ?? Math.random;
    this.eventId = dependencies.eventId ?? (() => crypto.randomUUID());
    this.onSettlement =
      dependencies.onSettlement ??
      (async (settlement) => {
        const namespace = this.env.MATCHMAKER;
        const stub = namespace.get(namespace.idFromName("global-v1"));
        const response = await stub.fetch("https://matchmaker.internal/internal/settle", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Yijing-Internal": "game-room",
          },
          body: JSON.stringify(settlement),
        });
        if (!response.ok) throw new Error(`Settlement failed with ${response.status}`);
      });
    this.initializeStorage();
    this.room = this.loadState();
  }

  private initializeStorage(): void {
    this.context.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS game_room_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.context.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS consumed_realtime_tickets (
        nonce TEXT PRIMARY KEY NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    );
    this.context.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS consumed_tickets_expiry_idx ON consumed_realtime_tickets (expires_at)",
    );
    this.context.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS chat_rate_limits (
        user_id TEXT PRIMARY KEY NOT NULL,
        tokens REAL NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
  }

  private loadState(): GameRoomState | null {
    const row = [...this.context.storage.sql.exec<PersistedStateRow>(
      "SELECT state_json FROM game_room_state WHERE singleton = 1",
    )][0];
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.state_json) as unknown;
      if (!isRecord(parsed) || parsed.schemaVersion !== 1 || typeof parsed.matchId !== "string") {
        throw new Error("Invalid room state");
      }
      return parsed as unknown as GameRoomState;
    } catch {
      throw new Error("GameRoomDO persistent state is corrupt.");
    }
  }

  private saveState(state: GameRoomState): void {
    const serialized = JSON.stringify(state);
    this.context.storage.transactionSync(() => {
      this.context.storage.sql.exec(
        `INSERT INTO game_room_state (singleton, state_json, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`,
        serialized,
        state.updatedAt,
      );
    });
    this.room = state;
  }

  private readonly nonceStore: TicketNonceStore = {
    consumeOnce: async (nonce, expiresAt) => {
      let consumed = false;
      const currentSeconds = Math.floor(this.now() / 1000);
      this.context.storage.transactionSync(() => {
        this.context.storage.sql.exec(
          "DELETE FROM consumed_realtime_tickets WHERE expires_at <= ?",
          currentSeconds,
        );
        const existing = [...this.context.storage.sql.exec<{ nonce: string }>(
          "SELECT nonce FROM consumed_realtime_tickets WHERE nonce = ? LIMIT 1",
          nonce,
        )][0];
        if (existing) return;
        this.context.storage.sql.exec(
          "INSERT INTO consumed_realtime_tickets (nonce, expires_at) VALUES (?, ?)",
          nonce,
          expiresAt,
        );
        consumed = true;
      });
      return consumed;
    },
  };

  private makeEvent(type: string, payload: unknown) {
    return {
      v: ONLINE_PROTOCOL_VERSION,
      type,
      eventId: this.eventId(),
      sentAt: this.now(),
      payload,
    };
  }

  private send(webSocket: HibernatableWebSocket, type: string, payload: unknown): void {
    if (webSocket.readyState !== 1) return;
    webSocket.send(JSON.stringify(this.makeEvent(type, payload)));
  }

  private consumeSocketToken(
    webSocket: HibernatableWebSocket,
    attachment: GameSocketAttachment,
    bucketName: keyof GameSocketRateLimits,
    now: number,
  ): boolean {
    const rateLimits = socketRateLimits(attachment.rateLimits, now);
    const bucket = rateLimits[bucketName];
    const options = SOCKET_RATE_LIMITS[bucketName];
    const tokens = Math.min(
      options.capacity,
      bucket.tokens + Math.max(0, now - bucket.updatedAt) / 1000 * options.refillPerSecond,
    );
    const allowed = tokens >= 1;
    rateLimits[bucketName] = {
      tokens: allowed ? tokens - 1 : tokens,
      updatedAt: now,
    };
    attachment.rateLimits = rateLimits;
    webSocket.serializeAttachment({ ...attachment, rateLimits });
    return allowed;
  }

  private closeForRateLimit(webSocket: HibernatableWebSocket): void {
    webSocket.close(1008, "Realtime rate limit exceeded");
  }

  private sendSnapshot(webSocket: HibernatableWebSocket, now = this.now()): void {
    if (!this.room) return;
    const snapshot = createOnlineGameSnapshot(this.room, now);
    const attachment = parseAttachment(webSocket);
    if (attachment) {
      webSocket.serializeAttachment({ ...attachment, lastRevision: snapshot.revision });
    }
    this.send(webSocket, "match.snapshot", snapshot);
  }

  private broadcastSnapshot(now = this.now()): void {
    for (const webSocket of this.context.getWebSockets()) {
      try {
        this.sendSnapshot(webSocket, now);
      } catch {
        webSocket.close(1011, "Snapshot delivery failed");
      }
    }
  }

  private sendCommandResponse(
    webSocket: HibernatableWebSocket,
    response: RoomCommandResponse,
  ): void {
    if (response.kind === "ack") {
      this.send(webSocket, "command.ack", {
        commandId: response.commandId,
        revision: response.revision,
      });
    } else if (response.kind === "reject") {
      this.send(webSocket, "command.reject", {
        commandId: response.commandId,
        code: response.code,
        ...(response.snapshot ? { snapshot: response.snapshot } : {}),
      });
    } else {
      this.send(webSocket, "match.snapshot", response.snapshot);
    }
  }

  private consumeChatToken(userId: string, now: number): boolean {
    let allowed = false;
    this.context.storage.transactionSync(() => {
      const row = [...this.context.storage.sql.exec<ChatRateRow>(
        "SELECT tokens, updated_at FROM chat_rate_limits WHERE user_id = ?",
        userId,
      )][0];
      const tokens = Math.min(3, (row?.tokens ?? 3) + Math.max(0, now - (row?.updated_at ?? now)) / 1000);
      allowed = tokens >= 1;
      this.context.storage.sql.exec(
        `INSERT INTO chat_rate_limits (user_id, tokens, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
        userId,
        allowed ? tokens - 1 : tokens,
        now,
      );
    });
    return allowed;
  }

  private async playersAreBlocked(): Promise<boolean> {
    if (!this.room) return true;
    const blocked = await this.env.DB.prepare(
      `SELECT 1 AS blocked FROM blocks
        WHERE (blocker_user_id = ? AND blocked_user_id = ?)
           OR (blocker_user_id = ? AND blocked_user_id = ?)
        LIMIT 1`,
    )
      .bind(
        this.room.players.black.userId,
        this.room.players.white.userId,
        this.room.players.white.userId,
        this.room.players.black.userId,
      )
      .first<{ blocked: number }>();
    return blocked?.blocked === 1;
  }

  private async handleSocialCommand(
    webSocket: HibernatableWebSocket,
    attachment: GameSocketAttachment,
    command: Extract<ClientCommand, { type: "chat.send" | "emote.send" }>,
  ): Promise<void> {
    if (!this.room || command.payload.matchId !== this.room.matchId || this.room.status !== "playing") {
      this.send(webSocket, "command.reject", {
        commandId: command.commandId,
        code: "match_not_playing",
      });
      return;
    }
    const now = this.now();
    if (!this.consumeChatToken(attachment.userId, now)) {
      this.send(webSocket, "command.reject", {
        commandId: command.commandId,
        code: "chat_rate_limited",
      });
      return;
    }
    if (await this.playersAreBlocked()) {
      this.send(webSocket, "command.reject", {
        commandId: command.commandId,
        code: "blocked_relationship",
      });
      return;
    }

    if (command.type === "emote.send") {
      if (!ALLOWED_EMOTES.has(command.payload.emote)) {
        this.send(webSocket, "command.reject", {
          commandId: command.commandId,
          code: "unsupported_emote",
        });
        return;
      }
      const id = `emote_${this.eventId()}`;
      for (const socket of this.context.getWebSockets()) {
        this.send(socket, "emote.message", {
          id,
          userId: attachment.userId,
          emote: command.payload.emote,
          createdAt: now,
        });
      }
      this.send(webSocket, "command.ack", {
        commandId: command.commandId,
        revision: this.room.revision,
      });
      return;
    }

    const id = `chat_${this.eventId()}`.slice(0, 96);
    const results = await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM chat_messages WHERE created_at < ?").bind(
        now - CHAT_RETENTION_MS,
      ),
      this.env.DB.prepare(
        `INSERT INTO chat_messages
          (id, match_id, sender_user_id, client_message_key, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        this.room.matchId,
        attachment.userId,
        command.commandId.toLowerCase(),
        command.payload.text,
        now,
      ),
    ]);
    if (results.some((result) => !result.success)) {
      this.send(webSocket, "command.reject", {
        commandId: command.commandId,
        code: "chat_store_failed",
      });
      return;
    }
    for (const socket of this.context.getWebSockets()) {
      this.send(socket, "chat.message", {
        id,
        userId: attachment.userId,
        text: command.payload.text,
        createdAt: now,
      });
    }
    this.send(webSocket, "command.ack", {
      commandId: command.commandId,
      revision: this.room.revision,
    });
  }

  private async scheduleAlarm(): Promise<void> {
    if (!this.room) return;
    if (this.room.settlementStatus === "pending") {
      await this.context.storage.setAlarm(this.now() + 5_000);
      return;
    }
    const next = nextGameRoomAlarm(this.room);
    if (next === null) {
      await this.context.storage.deleteAlarm();
      return;
    }
    await this.context.storage.setAlarm(Math.max(next, this.now()));
  }

  private async trySettlement(settlement?: RoomSettlement): Promise<void> {
    const pending = settlement ?? (this.room ? pendingRoomSettlement(this.room, this.now()) : undefined);
    if (!pending || !this.room) return;
    try {
      await this.onSettlement(pending);
      const completed = markRoomSettlementCompleted(this.room, this.now());
      if (completed !== this.room) this.saveState(completed);
    } catch {
      // The pending marker remains durable; the integration layer can retry idempotently.
    }
  }

  private async notifyActivation(startedAt: number): Promise<void> {
    if (!this.room) return;
    try {
      const namespace = this.env.MATCHMAKER;
      const stub = namespace.get(namespace.idFromName("global-v1"));
      await stub.fetch("https://matchmaker.internal/internal/activate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Yijing-Internal": "game-room",
        },
        body: JSON.stringify({ matchId: this.room.matchId, startedAt }),
      });
    } catch {
      // Settlement also accepts waiting rows, so a transient activation write is recoverable.
    }
  }

  private async normalizeCreateInput(value: unknown): Promise<CreateGameRoomInput> {
    if (!isRecord(value)) throw new Error("Invalid room payload");
    if (Array.isArray(value.players)) return value as unknown as CreateGameRoomInput;
    if (!isRecord(value.players) || !isRecord(value.players.black) || !isRecord(value.players.white)) {
      throw new Error("Invalid room players");
    }
    const blackUserId = value.players.black.userId;
    const whiteUserId = value.players.white.userId;
    if (typeof blackUserId !== "string" || typeof whiteUserId !== "string") {
      throw new Error("Invalid room player IDs");
    }

    const loadProfile = (userId: string) =>
      this.env.DB.prepare(
        `SELECT user_id, player_id, display_name, avatar_url
         FROM profiles
         WHERE user_id = ? AND status = 'active'
         LIMIT 1`,
      )
        .bind(userId)
        .first<RoomProfileRow>();
    const [black, white] = await Promise.all([
      loadProfile(blackUserId),
      loadProfile(whiteUserId),
    ]);
    if (!black || !white) throw new Error("Room player profile is unavailable");

    return {
      matchId: value.matchId as string,
      mode: value.mode as CreateGameRoomInput["mode"],
      players: [
        {
          userId: black.user_id,
          playerId: black.player_id,
          displayName: black.display_name,
          avatarUrl: normalizeClerkAvatarUrl(black.avatar_url),
          color: "black",
        },
        {
          userId: white.user_id,
          playerId: white.player_id,
          displayName: white.display_name,
          avatarUrl: normalizeClerkAvatarUrl(white.avatar_url),
          color: "white",
        },
      ],
      ...(typeof value.createdAt === "number" ? { createdAt: value.createdAt } : {}),
      ...(typeof value.confirmBy === "number" ? { confirmBy: value.confirmBy } : {}),
      ...(typeof value.turnDurationMs === "number"
        ? { turnDurationMs: value.turnDurationMs }
        : {}),
    };
  }

  private async handleCreate(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return json({ error: { code: "invalid_room", message: "Invalid room payload." } }, 400);
    }

    let input: CreateGameRoomInput;
    try {
      input = await this.normalizeCreateInput(raw);
    } catch {
      return json({ error: { code: "invalid_room", message: "Invalid room payload." } }, 422);
    }

    if (this.room) {
      if (this.room.matchId !== input.matchId) {
        return json({ error: { code: "room_already_initialized" } }, 409);
      }
      return json({ snapshot: createOnlineGameSnapshot(this.room, this.now()) });
    }

    try {
      const state = createGameRoomState(input, this.now());
      this.saveState(state);
      await this.scheduleAlarm();
      return json({ snapshot: createOnlineGameSnapshot(state, this.now()) }, 201);
    } catch {
      return json({ error: { code: "invalid_room", message: "Invalid room payload." } }, 422);
    }
  }

  private async handleSettlementComplete(request: Request): Promise<Response> {
    if (!this.room) return json({ error: { code: "room_not_found" } }, 404);
    let matchId: unknown;
    try {
      matchId = (await request.json() as { matchId?: unknown }).matchId;
    } catch {
      return json({ error: { code: "invalid_request" } }, 400);
    }
    if (matchId !== this.room.matchId) return json({ error: { code: "match_mismatch" } }, 409);
    this.saveState(markRoomSettlementCompleted(this.room, this.now()));
    return json({ ok: true });
  }

  private async handleConnect(request: Request): Promise<Response> {
    if (!this.room) return json({ error: { code: "room_not_found" } }, 404);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: { code: "websocket_upgrade_required" } }, 426);
    }
    const url = new URL(request.url);
    const ticket =
      request.headers.get("X-Yijing-Realtime-Ticket") ?? url.searchParams.get("ticket");
    if (!ticket) {
      return json({ error: { code: "invalid_realtime_ticket" } }, 401);
    }

    let claims;
    try {
      claims = await consumeRealtimeTicket(ticket, {
        secret: this.env.TICKET_SIGNING_SECRET,
        now: this.now,
        nonceStore: this.nonceStore,
        expected: {
          purpose: "game",
          target: realtimeTargetFor("game", this.room.matchId),
          matchId: this.room.matchId,
        },
      });
    } catch {
      return json({ error: { code: "invalid_realtime_ticket" } }, 401);
    }

    const color =
      this.room.players.black.userId === claims.userId
        ? "black"
        : this.room.players.white.userId === claims.userId
          ? "white"
          : null;
    if (!color) return json({ error: { code: "not_a_participant" } }, 403);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1] as HibernatableWebSocket;
    const attachment: GameSocketAttachment = {
      v: 1,
      userId: claims.userId,
      sessionId: claims.sessionId,
      color,
      lastRevision: this.room.revision,
      rateLimits: freshSocketRateLimits(this.now()),
    };
    this.context.acceptWebSocket(server, [`user:${claims.userId}`]);
    server.serializeAttachment(attachment);

    const transition = setRoomPlayerConnection(this.room, claims.userId, true, this.now());
    if (transition.changed) this.saveState(transition.state);
    await this.scheduleAlarm();
    this.send(server, "connection.ready", { userId: claims.userId, purpose: "game" });
    if (transition.broadcastSnapshot) this.broadcastSnapshot(this.now());
    else this.sendSnapshot(server, this.now());

    const init: CloudflareResponseInit = { status: 101, webSocket: client };
    return new Response(null, init);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/internal/create") {
      return this.handleCreate(request);
    }
    if (request.method === "POST" && url.pathname === "/internal/settlement-complete") {
      return this.handleSettlementComplete(request);
    }
    if (request.method === "GET" && url.pathname === "/internal/report-snapshot") {
      if (request.headers.get(INTERNAL_HEADER) !== "worker-api") {
        return json({ error: { code: "forbidden" } }, 403);
      }
      if (!this.room) return json({ error: { code: "room_not_found" } }, 404);
      return json({ snapshot: createOnlineGameSnapshot(this.room, this.now()) });
    }
    if (request.method === "GET" && url.pathname === "/connect") {
      return this.handleConnect(request);
    }
    return json({ error: { code: "not_found" } }, 404);
  }

  async webSocketMessage(webSocket: HibernatableWebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = parseAttachment(webSocket);
    if (!attachment || !this.room) {
      webSocket.close(1008, "Invalid connection state");
      return;
    }

    const byteLength =
      typeof message === "string"
        ? new TextEncoder().encode(message).byteLength
        : message.byteLength;
    if (byteLength > GAME_ROOM_MAX_MESSAGE_BYTES) {
      webSocket.close(1009, "Realtime frame too large");
      return;
    }

    const receivedAt = this.now();
    if (!this.consumeSocketToken(webSocket, attachment, "commands", receivedAt)) {
      this.closeForRateLimit(webSocket);
      return;
    }

    let command: ClientCommand;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      command = parseClientCommand(JSON.parse(text) as unknown);
    } catch (error) {
      this.send(webSocket, "error", {
        code: error instanceof ProtocolValidationError ? error.code : "invalid_message",
        message: "Invalid realtime command.",
      });
      return;
    }

    if (command.type === "ping") {
      if (!this.consumeSocketToken(webSocket, attachment, "ping", receivedAt)) {
        this.closeForRateLimit(webSocket);
        return;
      }
      this.send(webSocket, "pong", {
        clientNow: command.payload.clientNow,
        serverNow: this.now(),
      });
      return;
    }

    if (
      command.type === "match.resume" &&
      !this.consumeSocketToken(webSocket, attachment, "resume", receivedAt)
    ) {
      this.closeForRateLimit(webSocket);
      return;
    }

    if (command.type === "chat.send" || command.type === "emote.send") {
      await this.handleSocialCommand(webSocket, attachment, command);
      return;
    }

    if (
      command.type !== "match.confirm" &&
      command.type !== "match.resume" &&
      command.type !== "match.resign" &&
      command.type !== "move.submit"
    ) {
      this.send(webSocket, "command.reject", {
        commandId: command.commandId,
        code: "unsupported_room_command",
      });
      return;
    }

    const previousStatus = this.room.status;
    const transition = handleGameRoomCommand(
      this.room,
      attachment.userId,
      command as GameRoomCommand,
      this.now(),
      this.random,
    );
    this.saveState(transition.state);
    if (previousStatus === "awaiting-confirmation" && transition.state.status === "playing") {
      await this.notifyActivation(transition.state.turnStartedAt ?? this.now());
    }
    if (transition.response) this.sendCommandResponse(webSocket, transition.response);
    if (transition.broadcastSnapshot) this.broadcastSnapshot(this.now());
    await this.scheduleAlarm();
    await this.trySettlement(transition.settlement);
  }

  async webSocketClose(webSocket: HibernatableWebSocket): Promise<void> {
    const attachment = parseAttachment(webSocket);
    if (!attachment || !this.room) return;
    const hasAnotherConnection = this.context
      .getWebSockets(`user:${attachment.userId}`)
      .some((candidate) => candidate !== webSocket && candidate.readyState === 1);
    if (hasAnotherConnection) return;

    const transition = setRoomPlayerConnection(
      this.room,
      attachment.userId,
      false,
      this.now(),
    );
    if (transition.changed) {
      this.saveState(transition.state);
      this.broadcastSnapshot(this.now());
      await this.scheduleAlarm();
    }
  }

  async webSocketError(webSocket: HibernatableWebSocket): Promise<void> {
    await this.webSocketClose(webSocket);
    webSocket.close(1011, "WebSocket error");
  }

  async alarm(): Promise<void> {
    if (!this.room) return;
    const transition = advanceGameRoomClock(this.room, this.now(), this.random);
    if (transition.changed) {
      this.saveState(transition.state);
      this.broadcastSnapshot(this.now());
    }
    await this.trySettlement(transition.settlement);
    await this.scheduleAlarm();
  }
}
