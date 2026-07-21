import type {
  CloudflareResponseInit,
  CloudflareWebSocket,
  Env,
} from "./env";
import {
  authenticateClerkRequest,
  ClerkAuthError,
  getClerkUserSnapshot,
} from "./auth";
import { ApiError, handleApiRequest } from "./api";
import { OnlineRepository } from "./db/repository";
import {
  issueRealtimeTicket,
  RealtimeTicketConfigurationError,
  RealtimeTicketError,
  verifyRealtimeTicket,
} from "./ticket";
import {
  InputValidationError,
  parseRealtimeTicketRequest,
  realtimeTargetFor,
} from "./validation";

export { GameRoomDO, MatchmakerDO } from "./durable-objects";

const SERVICE_NAME = "yijing-reversi-online";
const rateLimitBuckets = new Map<string, { tokens: number; updatedAt: number }>();
const ECHO_MAX_MESSAGE_BYTES = 16 * 1024;
const ECHO_RATE_CAPACITY = 12;
const ECHO_RATE_REFILL_PER_SECOND = 6;
const ECHO_IDLE_TIMEOUT_MS = 30_000;

interface ErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

function responseHeaders(request: Request, env: Env): Headers {
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  const origin = request.headers.get("Origin");

  if (origin === env.ALLOWED_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", env.ALLOWED_ORIGIN);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Vary", "Origin");
  }

  return headers;
}

function json(
  request: Request,
  env: Env,
  body: unknown,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const headers = responseHeaders(request, env);

  if (extraHeaders) {
    new Headers(extraHeaders).forEach((value, key) => headers.set(key, value));
  }

  return Response.json(body, { status, headers });
}

function errorResponse(
  request: Request,
  env: Env,
  requestId: string,
  status: number,
  code: string,
  message: string,
  extraHeaders?: HeadersInit,
): Response {
  const body: ErrorBody = {
    error: { code, message, requestId },
  };
  return json(request, env, body, status, extraHeaders);
}

function hasDisallowedBrowserOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  return origin !== null && origin !== env.ALLOWED_ORIGIN;
}

function handlePreflight(request: Request, env: Env, requestId: string): Response {
  const origin = request.headers.get("Origin");

  if (origin !== env.ALLOWED_ORIGIN) {
    return errorResponse(
      request,
      env,
      requestId,
      403,
      "origin_not_allowed",
      "The request origin is not allowed.",
    );
  }

  const headers = responseHeaders(request, env);
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Request-ID");
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, DELETE, OPTIONS");
  headers.set("Access-Control-Max-Age", "600");
  headers.delete("Content-Type");
  return new Response(null, { status: 204, headers });
}

async function readJsonBody(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new InputValidationError("Content-Type must be application/json.");
  }
  const text = await request.text();
  if (!text || text.length > 16_384) {
    throw new InputValidationError("Request body is empty or too large.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InputValidationError("Request body is not valid JSON.");
  }
}

function consumeRateLimit(
  key: string,
  options: { capacity: number; refillPerSecond: number },
  now = Date.now(),
): boolean {
  const previous = rateLimitBuckets.get(key) ?? { tokens: options.capacity, updatedAt: now };
  const elapsedSeconds = Math.max(0, now - previous.updatedAt) / 1000;
  const tokens = Math.min(
    options.capacity,
    previous.tokens + elapsedSeconds * options.refillPerSecond,
  );
  if (tokens < 1) {
    rateLimitBuckets.set(key, { tokens, updatedAt: now });
    return false;
  }
  rateLimitBuckets.set(key, { tokens: tokens - 1, updatedAt: now });
  if (rateLimitBuckets.size > 10_000) {
    for (const [bucketKey, bucket] of rateLimitBuckets) {
      if (now - bucket.updatedAt > 10 * 60_000) rateLimitBuckets.delete(bucketKey);
    }
  }
  return true;
}

async function handleProtectedApi(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  try {
    const auth = await authenticateClerkRequest(request, env);
    if (!consumeRateLimit(`api:${auth.userId}`, { capacity: 30, refillPerSecond: 1 })) {
      return errorResponse(request, env, requestId, 429, "rate_limited", "Too many requests.", {
        "Retry-After": "1",
      });
    }
    const roomResponse = await handleFriendRoomApi(request, env, requestId, auth);
    if (roomResponse) return roomResponse;
    const isBootstrap =
      request.method === "POST" && new URL(request.url).pathname === "/api/me/bootstrap";
    const clerkBootstrap = isBootstrap
      ? await getClerkUserSnapshot(auth.userId, env)
      : undefined;
    const repository = new OnlineRepository(env.DB);
    const data = await handleApiRequest(request, {
      auth: { userId: auth.userId, sessionId: auth.sessionId },
      repository,
      clerkBootstrap,
      captureReportSnapshot: async (matchId) => {
        // Repository validation runs before this callback, so only a verified
        // participant can derive and wake the corresponding GameRoomDO.
        const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(matchId));
        const response = await stub.fetch("https://game-room.internal/internal/report-snapshot", {
          method: "GET",
          headers: { "X-Yijing-Internal": "worker-api" },
        });
        if (!response.ok) throw new Error("Authoritative report snapshot unavailable");
        const payload = await response.json() as { snapshot?: unknown };
        return payload.snapshot ?? { captured: false };
      },
    });
    return json(request, env, { v: 1, data, requestId });
  } catch (error) {
    if (error instanceof ClerkAuthError) {
      return errorResponse(request, env, requestId, error.status, error.code, error.message);
    }
    if (error instanceof ApiError) {
      const allow = error.details?.allow;
      return errorResponse(
        request,
        env,
        requestId,
        error.status,
        error.code,
        error.message,
        Array.isArray(allow) ? { Allow: allow.join(", ") } : undefined,
      );
    }
    return errorResponse(request, env, requestId, 500, "internal_error", "Request failed.");
  }
}

async function handleFriendRoomApi(
  request: Request,
  env: Env,
  requestId: string,
  auth: { userId: string; sessionId: string },
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname !== "/api/rooms" && pathname !== "/api/rooms/join") return null;
  if (request.method !== "POST") {
    return errorResponse(request, env, requestId, 405, "method_not_allowed", "Method not allowed.", {
      Allow: "POST, OPTIONS",
    });
  }
  let body: Record<string, unknown>;
  try {
    const value = await readJsonBody(request);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new InputValidationError("Request body must be an object.");
    }
    body = value as Record<string, unknown>;
  } catch (error) {
    return errorResponse(
      request,
      env,
      requestId,
      400,
      "invalid_input",
      error instanceof Error ? error.message : "Invalid request.",
    );
  }

  const internalPath = pathname === "/api/rooms" ? "/internal/friend/create" : "/internal/friend/join";
  const payload: Record<string, unknown> = {
    userId: auth.userId,
    sessionId: auth.sessionId,
  };
  if (pathname === "/api/rooms") {
    if (body.turnDurationMs !== 15_000 && body.turnDurationMs !== 30_000 && body.turnDurationMs !== 60_000) {
      return errorResponse(request, env, requestId, 400, "invalid_turn_duration", "Invalid turn duration.");
    }
    payload.turnDurationMs = body.turnDurationMs;
  } else {
    if (typeof body.roomCode !== "string" || !/^[A-HJ-NP-Z2-9]{6}$/i.test(body.roomCode)) {
      return errorResponse(request, env, requestId, 400, "invalid_room_code", "Invalid room code.");
    }
    payload.roomCode = body.roomCode.toUpperCase();
  }
  const namespace = env.MATCHMAKER;
  const stub = namespace.get(namespace.idFromName("global-v1"));
  const response = await stub.fetch(`https://matchmaker.internal${internalPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Yijing-Internal": "worker-api",
    },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({ error: { code: "room_service_failed" } }));
  if (!response.ok) {
    const error =
      typeof data === "object" && data !== null && "error" in data
        ? (data as { error?: { code?: string; message?: string } }).error
        : undefined;
    return errorResponse(
      request,
      env,
      requestId,
      response.status,
      error?.code ?? "room_service_failed",
      error?.message ?? "Friend room request failed.",
    );
  }
  return json(request, env, { v: 1, data, requestId }, response.status);
}

async function handleRealtimeTicket(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(request, env, requestId, 405, "method_not_allowed", "Method not allowed.", {
      Allow: "POST, OPTIONS",
    });
  }

  try {
    const auth = await authenticateClerkRequest(request, env);
    if (!consumeRateLimit(`ticket:${auth.userId}`, { capacity: 8, refillPerSecond: 1 / 3 })) {
      return errorResponse(request, env, requestId, 429, "rate_limited", "Too many ticket requests.", {
        "Retry-After": "3",
      });
    }
    const input = parseRealtimeTicketRequest(await readJsonBody(request));
    // Resolve game membership before deriving a DO id. This prevents an
    // authenticated non-participant from using ticket issuance to wake an
    // arbitrary GameRoomDO.
    if (input.purpose === "game" && input.matchId) {
      await new OnlineRepository(env.DB).getMatch(auth.userId, input.matchId);
    }
    const issued = await issueRealtimeTicket(
      {
        userId: auth.userId,
        sessionId: auth.sessionId,
        purpose: input.purpose,
        ...(input.matchId ? { matchId: input.matchId } : {}),
      },
      { secret: env.TICKET_SIGNING_SECRET },
    );
    return json(request, env, {
      v: 1,
      data: {
        ticket: issued.ticket,
        expiresAt: issued.expiresAt,
        expiresIn: issued.expiresIn,
        purpose: issued.claims.purpose,
        target: issued.claims.target,
      },
      requestId,
    });
  } catch (error) {
    if (error instanceof ClerkAuthError) {
      return errorResponse(request, env, requestId, error.status, error.code, error.message);
    }
    if (error instanceof InputValidationError) {
      return errorResponse(request, env, requestId, 400, error.code, error.message);
    }
    if (error instanceof ApiError) {
      return errorResponse(
        request,
        env,
        requestId,
        403,
        "match_access_denied",
        "The requested game is unavailable to this player.",
      );
    }
    if (error instanceof RealtimeTicketConfigurationError) {
      return errorResponse(request, env, requestId, 503, "service_not_configured", "Realtime service is unavailable.");
    }
    return errorResponse(request, env, requestId, 500, "internal_error", "Unable to issue realtime ticket.");
  }
}

async function handleRealtimeUpgrade(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(request, env, requestId, 426, "websocket_upgrade_required", "A WebSocket upgrade is required.", {
      Upgrade: "websocket",
    });
  }
  if (request.headers.get("Origin") !== env.ALLOWED_ORIGIN) {
    return errorResponse(request, env, requestId, 403, "origin_not_allowed", "The request origin is not allowed.");
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get("ticket") ?? "";

  try {
    const requestedScope = parseRealtimeTicketRequest({
      purpose: url.searchParams.get("purpose"),
      ...(url.searchParams.has("matchId") ? { matchId: url.searchParams.get("matchId") } : {}),
    });
    const target = realtimeTargetFor(requestedScope.purpose, requestedScope.matchId);
    const claims = await verifyRealtimeTicket(ticket, {
      secret: env.TICKET_SIGNING_SECRET,
      expected: {
        purpose: requestedScope.purpose,
        target,
        ...(requestedScope.matchId ? { matchId: requestedScope.matchId } : {}),
      },
    });

    const namespace = claims.purpose === "game" ? env.GAME_ROOM : env.MATCHMAKER;
    const objectName = claims.purpose === "game" ? claims.matchId! : "global-v1";
    const stub = namespace.get(namespace.idFromName(objectName));
    const headers = new Headers(request.headers);
    headers.set("X-Yijing-Realtime-Ticket", ticket);
    headers.set("X-Request-ID", requestId);
    const internalRequest = new Request("https://realtime.internal/connect", {
      method: "GET",
      headers,
    });
    return stub.fetch(internalRequest);
  } catch (error) {
    if (error instanceof InputValidationError) {
      return errorResponse(request, env, requestId, 400, error.code, error.message);
    }
    if (error instanceof RealtimeTicketError) {
      return errorResponse(request, env, requestId, 401, error.code, error.message);
    }
    return errorResponse(request, env, requestId, 401, "invalid_ticket", "Realtime ticket is invalid.");
  }
}

async function handleHealth(request: Request, env: Env, requestId: string): Promise<Response> {
  let d1Status: "ok" | "unavailable" = "unavailable";

  try {
    const result = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    if (result?.ok === 1) {
      d1Status = "ok";
    }
  } catch {
    // Health output deliberately omits database errors and binding details.
  }

  const status = d1Status === "ok" ? 200 : 503;
  const body = {
    ok: d1Status === "ok",
    service: SERVICE_NAME,
    version: env.APP_VERSION,
    environment: env.APP_ENVIRONMENT,
    requestId,
    timestamp: new Date().toISOString(),
    d1: { status: d1Status },
  };

  if (request.method === "HEAD") {
    const headers = responseHeaders(request, env);
    headers.set("x-service-version", env.APP_VERSION);
    return new Response(null, { status, headers });
  }

  return json(request, env, body, status);
}

function handleWebSocketEcho(request: Request, env: Env, requestId: string): Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(
      request,
      env,
      requestId,
      426,
      "websocket_upgrade_required",
      "This endpoint requires a WebSocket upgrade.",
      { Upgrade: "websocket" },
    );
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  let tokens = ECHO_RATE_CAPACITY;
  let updatedAt = Date.now();
  let closed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const close = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    server.close(code, reason);
  };
  const armIdleTimeout = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => close(1001, "Echo idle timeout"), ECHO_IDLE_TIMEOUT_MS);
  };
  armIdleTimeout();

  server.addEventListener("message", (event) => {
    const byteLength =
      typeof event.data === "string"
        ? new TextEncoder().encode(event.data).byteLength
        : event.data instanceof ArrayBuffer
          ? event.data.byteLength
          : null;
    if (byteLength === null) {
      close(1003, "Unsupported frame type");
      return;
    }
    if (byteLength > ECHO_MAX_MESSAGE_BYTES) {
      close(1009, "Echo frame too large");
      return;
    }

    const now = Date.now();
    tokens = Math.min(
      ECHO_RATE_CAPACITY,
      tokens + Math.max(0, now - updatedAt) / 1000 * ECHO_RATE_REFILL_PER_SECOND,
    );
    updatedAt = now;
    if (tokens < 1) {
      close(1008, "Echo rate limit exceeded");
      return;
    }
    tokens -= 1;
    armIdleTimeout();
    try {
      server.send(event.data);
    } catch {
      close(1011, "Echo failed");
    }
  });
  server.addEventListener("error", () => {
    close(1011, "WebSocket error");
  });
  server.addEventListener("close", () => {
    closed = true;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
  });

  const init: CloudflareResponseInit = { status: 101, webSocket: client };
  return new Response(null, init);
}

export async function fetchHandler(request: Request, env: Env): Promise<Response> {
  const requestId = request.headers.get("X-Request-ID") || crypto.randomUUID();
  const url = new URL(request.url);

  if (hasDisallowedBrowserOrigin(request, env)) {
    return errorResponse(
      request,
      env,
      requestId,
      403,
      "origin_not_allowed",
      "The request origin is not allowed.",
    );
  }

  if (request.method === "OPTIONS") {
    return handlePreflight(request, env, requestId);
  }

  if (url.pathname === "/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse(request, env, requestId, 405, "method_not_allowed", "Method not allowed.", {
        Allow: "GET, HEAD, OPTIONS",
      });
    }
    return handleHealth(request, env, requestId);
  }

  if (url.pathname === "/ws-echo") {
    if (env.APP_ENVIRONMENT !== "development") {
      return errorResponse(request, env, requestId, 404, "not_found", "Route not found.");
    }
    if (request.method !== "GET") {
      return errorResponse(request, env, requestId, 405, "method_not_allowed", "Method not allowed.", {
        Allow: "GET, OPTIONS",
      });
    }
    return handleWebSocketEcho(request, env, requestId);
  }

  if (url.pathname === "/api/realtime-ticket") {
    return handleRealtimeTicket(request, env, requestId);
  }

  if (url.pathname === "/realtime") {
    return handleRealtimeUpgrade(request, env, requestId);
  }

  if (url.pathname.startsWith("/api/")) {
    return handleProtectedApi(request, env, requestId);
  }

  return errorResponse(request, env, requestId, 404, "not_found", "Route not found.");
}

const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    return fetchHandler(request, env);
  },
};

export default worker;

export type { CloudflareWebSocket };
