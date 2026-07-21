import { isOnlineGameSnapshot, parseServerEvent } from "./protocol";
import {
  ONLINE_PROTOCOL_VERSION,
  type ClientCommand,
  type ConnectionState,
  type OnlineGameSnapshot,
  type OnlineQueueMode,
  type RealtimePurpose,
  type ServerEvent,
} from "./types";
import { OnlineApiError, type OnlineApiClient } from "./api-client";

const RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const;
const OPEN_READY_STATE = 1;
const MAX_REMEMBERED_EVENT_IDS = 256;

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface PendingMove {
  commandId: string;
  index: number;
  expectedRevision: number;
  sentAt: number;
}

export interface OnlineSocketError {
  code: string;
  message: string;
}

export interface OnlineSocketState {
  connectionState: ConnectionState;
  gameSnapshot: OnlineGameSnapshot | null;
  pendingMove: PendingMove | null;
  serverTimeOffsetMs: number;
  latencyMs: number | null;
  lastError: OnlineSocketError | null;
  reconnectAttempt: number;
}

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;
type StateListener = () => void;
type EventListener = (event: ServerEvent) => void;

export interface OnlineSocketClientOptions {
  apiClient: Pick<OnlineApiClient, "getRealtimeTicket">;
  realtimeBaseUrl: string;
  purpose: RealtimePurpose;
  matchId?: string;
  webSocketFactory?: (url: string) => WebSocketLike;
  now?: () => number;
  random?: () => number;
  commandId?: () => string;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
  pingIntervalMs?: number;
}

export class OnlineSocketClientError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OnlineSocketClientError";
  }
}

function createWebSocket(url: string): WebSocketLike {
  return new WebSocket(url);
}

function defaultCommandId(): string {
  return crypto.randomUUID();
}

function websocketEndpoint(baseUrl: string): URL {
  const url = new URL(baseUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new Error("Realtime base URL must use HTTP(S) or WS(S).");
  }

  const basePath = url.pathname.replace(/\/$/, "");
  url.pathname = basePath.endsWith("/realtime") ? basePath : `${basePath}/realtime`;
  url.search = "";
  url.hash = "";
  return url;
}

function errorMessage(error: unknown): OnlineSocketError {
  if (error instanceof OnlineApiError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof OnlineSocketClientError) {
    return { code: error.code, message: error.message };
  }
  return { code: "realtime_unavailable", message: "Unable to connect to online play." };
}

function isPermanentTicketError(error: unknown): boolean {
  return (
    error instanceof OnlineApiError &&
    (error.status === 401 || error.status === 403 || error.code === "not_authenticated")
  );
}

/**
 * Ticketed realtime client. Game state changes only when a runtime-validated,
 * server-authored full snapshot arrives; submitting a move never mutates it.
 */
export class OnlineSocketClient {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly commandId: () => string;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly setTimeoutImpl: typeof globalThis.setTimeout;
  private readonly clearTimeoutImpl: typeof globalThis.clearTimeout;
  private readonly pingIntervalMs: number;
  private readonly endpoint: URL;
  private readonly stateListeners = new Set<StateListener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly rememberedEventIds = new Set<string>();
  private readonly rememberedEventOrder: string[] = [];

  private state: OnlineSocketState = {
    connectionState: "idle",
    gameSnapshot: null,
    pendingMove: null,
    serverTimeOffsetMs: 0,
    latencyMs: null,
    lastError: null,
    reconnectAttempt: 0,
  };
  private socket: WebSocketLike | null = null;
  private reconnectTimer: TimerHandle | null = null;
  private pingTimer: TimerHandle | null = null;
  private generation = 0;
  private opening = false;
  private stopped = true;
  private networkOnline = true;

  constructor(private readonly options: OnlineSocketClientOptions) {
    if (options.purpose === "game" && !options.matchId) {
      throw new Error("A matchId is required for a game realtime connection.");
    }
    if (options.purpose !== "game" && options.matchId) {
      throw new Error("matchId is only valid for a game realtime connection.");
    }
    this.endpoint = websocketEndpoint(options.realtimeBaseUrl);
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.commandId = options.commandId ?? defaultCommandId;
    this.webSocketFactory = options.webSocketFactory ?? createWebSocket;
    this.setTimeoutImpl = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    this.clearTimeoutImpl = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    this.pingIntervalMs = options.pingIntervalMs ?? 15_000;
  }

  getSnapshot = (): OnlineSocketState => this.state;

  subscribe = (listener: StateListener): (() => void) => {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  };

  subscribeEvents(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  connect(): void {
    if (!this.stopped && (this.socket || this.reconnectTimer || this.opening)) return;
    this.stopped = false;
    if (!this.networkOnline) {
      this.update({ connectionState: "offline" });
      return;
    }
    void this.open(false);
  }

  disconnect(): void {
    this.stopped = true;
    this.generation += 1;
    this.opening = false;
    this.clearReconnectTimer();
    this.clearPingTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState <= OPEN_READY_STATE) socket.close(1000, "Client disconnect");
    this.update({ connectionState: "idle", pendingMove: null, reconnectAttempt: 0 });
  }

  setNetworkOnline(online: boolean): void {
    if (this.networkOnline === online) return;
    this.networkOnline = online;
    if (!online) {
      this.generation += 1;
      this.opening = false;
      this.clearReconnectTimer();
      this.clearPingTimer();
      const socket = this.socket;
      this.socket = null;
      if (socket && socket.readyState <= OPEN_READY_STATE) socket.close(1000, "Network offline");
      if (!this.stopped) this.update({ connectionState: "offline", pendingMove: null });
      return;
    }
    if (!this.stopped) {
      this.update({ connectionState: "reconnecting" });
      void this.open(true);
    }
  }

  confirmMatch(): string {
    return this.sendCommand("match.confirm", { matchId: this.requiredMatchId() });
  }

  resumeMatch(): string {
    return this.sendCommand("match.resume", {
      matchId: this.requiredMatchId(),
      lastSeenRevision: this.state.gameSnapshot?.revision ?? 0,
    });
  }

  submitMove(index: number): string {
    if (!Number.isInteger(index) || index < 0 || index > 63) {
      throw new OnlineSocketClientError("invalid_move", "Move index must be from 0 to 63.");
    }
    if (this.state.pendingMove) {
      throw new OnlineSocketClientError("move_pending", "A move is already awaiting the server.");
    }
    const snapshot = this.state.gameSnapshot;
    if (!snapshot || snapshot.matchId !== this.requiredMatchId()) {
      throw new OnlineSocketClientError("snapshot_unavailable", "The authoritative game state is unavailable.");
    }
    const sentAt = this.now();
    const commandId = this.sendCommand(
      "move.submit",
      { matchId: snapshot.matchId, expectedRevision: snapshot.revision, index },
      sentAt,
    );
    this.update({
      pendingMove: { commandId, index, expectedRevision: snapshot.revision, sentAt },
    });
    return commandId;
  }

  resignMatch(): string {
    const snapshot = this.state.gameSnapshot;
    if (!snapshot) {
      throw new OnlineSocketClientError("snapshot_unavailable", "The authoritative game state is unavailable.");
    }
    return this.sendCommand("match.resign", {
      matchId: this.requiredMatchId(),
      expectedRevision: snapshot.revision,
    });
  }

  sendChat(text: string): string {
    return this.sendCommand("chat.send", {
      matchId: this.requiredMatchId(),
      text: text.trim(),
    });
  }

  sendEmote(emote: string): string {
    return this.sendCommand("emote.send", {
      matchId: this.requiredMatchId(),
      emote,
    });
  }

  joinQueue(mode: OnlineQueueMode, elo: number): string {
    return this.sendCommand("queue.join", { mode, elo });
  }

  leaveQueue(): string {
    return this.sendCommand("queue.leave", {});
  }

  inviteFriend(
    playerId: string,
    roomCode: string,
    turnDurationMs: 15_000 | 30_000 | 60_000,
  ): string {
    return this.sendCommand("friend.invite", { playerId, roomCode, turnDurationMs });
  }

  declineFriendInvite(inviteId: string): string {
    return this.sendCommand("friend.invite.decline", { inviteId });
  }

  queryPresence(playerIds: string[]): string {
    return this.sendCommand("presence.query", { playerIds });
  }

  ping(): string {
    return this.sendCommand("ping", { clientNow: this.now() });
  }

  private requiredMatchId(): string {
    if (!this.options.matchId) {
      throw new OnlineSocketClientError("match_required", "This action requires a game connection.");
    }
    return this.options.matchId;
  }

  private update(patch: Partial<OnlineSocketState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.stateListeners) listener();
  }

  private async open(isReconnect: boolean): Promise<void> {
    if (this.stopped || !this.networkOnline || this.socket || this.opening) return;
    const generation = ++this.generation;
    this.opening = true;
    this.update({
      connectionState: isReconnect ? "reconnecting" : "ticketing",
      lastError: null,
    });

    try {
      const ticket = await this.options.apiClient.getRealtimeTicket({
        purpose: this.options.purpose,
        ...(this.options.matchId ? { matchId: this.options.matchId } : {}),
      });
      if (this.stopped || generation !== this.generation || !this.networkOnline) return;

      const url = new URL(this.endpoint);
      url.searchParams.set("ticket", ticket.ticket);
      url.searchParams.set("purpose", this.options.purpose);
      if (this.options.matchId) url.searchParams.set("matchId", this.options.matchId);

      this.update({ connectionState: isReconnect ? "reconnecting" : "connecting" });
      const socket = this.webSocketFactory(url.toString());
      this.socket = socket;
      socket.onopen = () => {
        if (this.stopped || generation !== this.generation || this.socket !== socket) return;
        this.update({ connectionState: "connected", lastError: null });
        this.startPingTimer();
        if (this.options.purpose === "game") this.resumeMatch();
      };
      socket.onmessage = (event) => {
        if (generation !== this.generation || this.socket !== socket) return;
        this.handleMessage(event.data);
      };
      socket.onerror = () => {
        if (generation !== this.generation || this.socket !== socket) return;
        this.update({
          lastError: { code: "websocket_error", message: "The realtime connection was interrupted." },
        });
      };
      socket.onclose = () => {
        if (generation !== this.generation || this.socket !== socket) return;
        this.socket = null;
        this.clearPingTimer();
        if (!this.stopped) {
          this.update({ pendingMove: null });
          this.scheduleReconnect();
        }
      };
    } catch (error) {
      if (this.stopped || generation !== this.generation) return;
      this.socket = null;
      const lastError = errorMessage(error);
      if (isPermanentTicketError(error)) {
        this.stopped = true;
        this.update({ connectionState: "failed", lastError });
      } else {
        this.update({ lastError });
        this.scheduleReconnect();
      }
    } finally {
      if (generation === this.generation) this.opening = false;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (!this.networkOnline) {
      this.update({ connectionState: "offline" });
      return;
    }
    this.clearReconnectTimer();
    const attempt = this.state.reconnectAttempt;
    const baseDelay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    const delay = Math.round(baseDelay * (0.8 + this.random() * 0.4));
    this.update({ connectionState: "reconnecting", reconnectAttempt: attempt + 1 });
    this.reconnectTimer = this.setTimeoutImpl(() => {
      this.reconnectTimer = null;
      void this.open(true);
    }, delay);
  }

  private startPingTimer(): void {
    this.clearPingTimer();
    if (this.pingIntervalMs <= 0) return;
    this.pingTimer = this.setTimeoutImpl(() => {
      this.pingTimer = null;
      if (this.socket?.readyState === OPEN_READY_STATE) {
        try {
          this.ping();
        } catch {
          // A close event owns reconnect scheduling.
        }
        this.startPingTimer();
      }
    }, this.pingIntervalMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    this.clearTimeoutImpl(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private clearPingTimer(): void {
    if (this.pingTimer === null) return;
    this.clearTimeoutImpl(this.pingTimer);
    this.pingTimer = null;
  }

  private sendCommand<T extends ClientCommand["type"]>(
    type: T,
    payload: Extract<ClientCommand, { type: T }>["payload"],
    sentAt = this.now(),
  ): string {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN_READY_STATE) {
      throw new OnlineSocketClientError("not_connected", "The realtime connection is not ready.");
    }
    const commandId = this.commandId();
    const command = {
      v: ONLINE_PROTOCOL_VERSION,
      type,
      commandId,
      sentAt,
      payload,
    } as Extract<ClientCommand, { type: T }>;
    socket.send(JSON.stringify(command));
    return commandId;
  }

  private rememberEvent(eventId: string): boolean {
    if (this.rememberedEventIds.has(eventId)) return false;
    this.rememberedEventIds.add(eventId);
    this.rememberedEventOrder.push(eventId);
    if (this.rememberedEventOrder.length > MAX_REMEMBERED_EVENT_IDS) {
      const oldest = this.rememberedEventOrder.shift();
      if (oldest) this.rememberedEventIds.delete(oldest);
    }
    return true;
  }

  private handleMessage(data: unknown): void {
    let event: ServerEvent;
    try {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
      event = parseServerEvent(JSON.parse(text) as unknown);
    } catch {
      this.update({
        lastError: { code: "invalid_server_event", message: "An invalid realtime event was ignored." },
      });
      return;
    }
    if (!this.rememberEvent(event.eventId)) return;
    try {
      this.processEvent(event);
    } catch {
      this.update({
        lastError: { code: "invalid_server_event", message: "An invalid realtime event was ignored." },
      });
      return;
    }
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // A consumer exception must not poison the realtime transport.
      }
    }
  }

  private processEvent(event: ServerEvent): void {
    if (event.type === "connection.ready") {
      if (event.payload.purpose !== this.options.purpose) {
        throw new Error("Realtime purpose mismatch");
      }
      this.update({ connectionState: "connected", reconnectAttempt: 0, lastError: null });
      return;
    }

    if (event.type === "match.snapshot") {
      this.applySnapshot(event.payload);
      return;
    }

    if (event.type === "command.ack") {
      if (this.state.pendingMove?.commandId === event.payload.commandId) {
        this.update({ pendingMove: null });
      }
      return;
    }

    if (event.type === "command.reject") {
      const patch: Partial<OnlineSocketState> = {
        lastError: { code: event.payload.code, message: "The server rejected the command." },
      };
      if (this.state.pendingMove?.commandId === event.payload.commandId) patch.pendingMove = null;
      this.update(patch);
      if (event.payload.snapshot && isOnlineGameSnapshot(event.payload.snapshot)) {
        this.applySnapshot(event.payload.snapshot);
      }
      return;
    }

    if (event.type === "pong") {
      if (
        !Number.isFinite(event.payload.clientNow) ||
        !Number.isFinite(event.payload.serverNow)
      ) {
        throw new Error("Invalid pong timestamps");
      }
      const receivedAt = this.now();
      const roundTrip = Math.max(0, receivedAt - event.payload.clientNow);
      this.update({
        latencyMs: Math.round(roundTrip),
        serverTimeOffsetMs: event.payload.serverNow - (event.payload.clientNow + roundTrip / 2),
      });
      return;
    }

    if (event.type === "error") {
      this.update({ lastError: { code: event.payload.code, message: event.payload.message } });
    }
  }

  private applySnapshot(snapshot: OnlineGameSnapshot): void {
    if (!Number.isFinite(snapshot.serverNow)) {
      throw new Error("Invalid snapshot server time");
    }
    if (this.options.matchId && snapshot.matchId !== this.options.matchId) {
      this.update({
        lastError: { code: "match_mismatch", message: "A snapshot for another match was ignored." },
      });
      return;
    }
    const current = this.state.gameSnapshot;
    if (current && snapshot.revision < current.revision) return;

    const patch: Partial<OnlineSocketState> = {
      gameSnapshot: snapshot,
      serverTimeOffsetMs: snapshot.serverNow - this.now(),
    };
    if (
      this.state.pendingMove &&
      snapshot.revision > this.state.pendingMove.expectedRevision
    ) {
      patch.pendingMove = null;
    }
    this.update(patch);
  }
}

export function createOnlineSocketClient(
  options: OnlineSocketClientOptions,
): OnlineSocketClient {
  return new OnlineSocketClient(options);
}
