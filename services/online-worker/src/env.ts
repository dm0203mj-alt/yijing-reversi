import type { D1DatabaseLike } from "./db/d1";

export type AppEnvironment = "development" | "production" | "test";
export type ClerkInstanceType = "development" | "production";

export interface DurableObjectIdLike {
  toString(): string;
}

export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  newUniqueId(): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface DurableObjectStateLike {
  readonly id: DurableObjectIdLike;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface Env {
  DB: D1DatabaseLike;
  MATCHMAKER: DurableObjectNamespaceLike;
  GAME_ROOM: DurableObjectNamespaceLike;
  APP_ENVIRONMENT: AppEnvironment;
  APP_VERSION: string;
  ALLOWED_ORIGIN: string;
  CLERK_ISSUER: string;
  CLERK_AUDIENCE: string;
  CLERK_INSTANCE_TYPE: ClerkInstanceType;
  CLERK_PUBLISHABLE_KEY: string;
  CLERK_SECRET_KEY: string;
  CLERK_JWT_KEY: string;
  TICKET_SIGNING_SECRET: string;
}

export interface CloudflareWebSocket extends WebSocket {
  accept(): void;
}

export interface CloudflareWebSocketPair {
  0: CloudflareWebSocket;
  1: CloudflareWebSocket;
}

export interface CloudflareResponseInit extends ResponseInit {
  webSocket?: CloudflareWebSocket;
}

declare global {
  const WebSocketPair: {
    new (): CloudflareWebSocketPair;
  };
}
