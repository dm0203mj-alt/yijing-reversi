import type { CloudflareWebSocket, DurableObjectStateLike } from "./env";
import type { D1DatabaseLike } from "./db/d1";

export interface DurableObjectSqlCursorLike<T = Record<string, unknown>> extends Iterable<T> {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface DurableObjectSqlStorageLike {
  exec<T = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): DurableObjectSqlCursorLike<T>;
}

export interface DurableObjectStorageLike {
  readonly sql: DurableObjectSqlStorageLike;
  transactionSync<T>(callback: () => T): T;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface HibernatableWebSocket extends CloudflareWebSocket {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface GameRoomDurableObjectContext extends DurableObjectStateLike {
  readonly storage: DurableObjectStorageLike;
  acceptWebSocket(webSocket: HibernatableWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): HibernatableWebSocket[];
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

/** Key/value storage surface used by the matchmaker's compact persisted snapshot. */
export interface DurableObjectStorageRuntime {
  readonly sql?: DurableObjectSqlStorageLike;
  transactionSync?<T>(callback: () => T): T;
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableObjectStateRuntime extends DurableObjectStateLike {
  readonly storage: DurableObjectStorageRuntime;
  acceptWebSocket(webSocket: HibernatingWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): HibernatingWebSocket[];
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

export type HibernatingWebSocket = HibernatableWebSocket;

export interface MatchmakerRuntimeEnv {
  DB: D1DatabaseLike;
  GAME_ROOM: {
    idFromName(name: string): unknown;
    get(id: unknown): {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    };
  };
  TICKET_SIGNING_SECRET: string;
}

export interface WebSocketResponseInit extends ResponseInit {
  webSocket: WebSocket;
}
