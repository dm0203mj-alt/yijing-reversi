import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  DurableObjectSqlCursorLike,
  GameRoomDurableObjectContext,
  HibernatableWebSocket,
} from "../src/do-runtime";
import type { Env } from "../src/env";
import { GAME_ROOM_MAX_MESSAGE_BYTES, GameRoomDO } from "../src/game-room-do";

const NOW = 1_800_000_000_000;

class MemoryCursor<T> implements DurableObjectSqlCursorLike<T> {
  readonly rowsRead: number;
  readonly rowsWritten: number;

  constructor(
    private readonly rows: T[],
    rowsWritten = 0,
  ) {
    this.rowsRead = rows.length;
    this.rowsWritten = rowsWritten;
  }

  [Symbol.iterator](): Iterator<T> {
    return this.rows[Symbol.iterator]();
  }
}

class MemoryRoomSql {
  stateJson: string | null = null;

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
    const normalized = query.replace(/\s+/g, " ").trim().toLowerCase();
    if (normalized.startsWith("select state_json")) {
      const rows = this.stateJson === null ? [] : [{ state_json: this.stateJson }];
      return new MemoryCursor(rows as T[]);
    }
    if (normalized.startsWith("insert into game_room_state")) {
      this.stateJson = String(bindings[0]);
      return new MemoryCursor<T>([], 1);
    }
    return new MemoryCursor<T>([]);
  }
}

function makeContext(sql: MemoryRoomSql) {
  let alarmAt: number | null = null;
  const context = {
    id: { toString: () => "room-object" },
    storage: {
      sql,
      transactionSync<T>(callback: () => T): T {
        return callback();
      },
      async setAlarm(value: number | Date) {
        alarmAt = value instanceof Date ? value.getTime() : value;
      },
      async deleteAlarm() {
        alarmAt = null;
      },
    },
    acceptWebSocket() {},
    getWebSockets: () => [] as HibernatableWebSocket[],
    blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
  } as GameRoomDurableObjectContext;
  return { context, alarm: () => alarmAt };
}

function makeEnv(): Env {
  const profiles = new Map([
    [
      "user_black",
      {
        user_id: "user_black",
        player_id: "BLACK001",
        display_name: "Black Player",
        avatar_url: null,
      },
    ],
    [
      "user_white",
      {
        user_id: "user_white",
        player_id: "WHITE001",
        display_name: "White Player",
        avatar_url: "https://img.clerk.com/white.webp",
      },
    ],
  ]);
  return {
    DB: {
      prepare() {
        let userId = "";
        return {
          bind(value: unknown) {
            userId = String(value);
            return this;
          },
          async first<T>() {
            return (profiles.get(userId) ?? null) as T | null;
          },
          async all<T>() {
            return { success: true, results: [] as T[] };
          },
          async run<T>() {
            return { success: true, results: [] as T[] };
          },
        };
      },
      async batch<T>() {
        return [] as Array<{ success: boolean; results?: T[] }>;
      },
    },
    MATCHMAKER: {} as Env["MATCHMAKER"],
    GAME_ROOM: {} as Env["GAME_ROOM"],
    APP_ENVIRONMENT: "test",
    APP_VERSION: "0.1.0",
    ALLOWED_ORIGIN: "https://dm0203mj-alt.github.io",
    CLERK_ISSUER: "https://example.clerk.accounts.dev",
    CLERK_AUDIENCE: "yijing-reversi-online",
    CLERK_INSTANCE_TYPE: "development",
    CLERK_PUBLISHABLE_KEY: "pk_test_example",
    CLERK_SECRET_KEY: "sk_test_example",
    CLERK_JWT_KEY: "test-key",
    TICKET_SIGNING_SECRET: "x".repeat(64),
  };
}

const CREATE_PAYLOAD = {
  matchId: "match_0001",
  mode: "ranked",
  confirmBy: NOW + 10_000,
  players: {
    black: { userId: "user_black", sessionId: "sess_black" },
    white: { userId: "user_white", sessionId: "sess_white" },
  },
} as const;

function createRequest(): Request {
  return new Request("https://game-room.internal/internal/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(CREATE_PAYLOAD),
  });
}

function makeGameSocket() {
  let readyState = 1;
  let attachment: unknown = {
    v: 1,
    userId: "user_black",
    sessionId: "sess_black",
    color: "black",
    lastRevision: 0,
  };
  const sent: string[] = [];
  const closes: Array<{ code?: number; reason?: string }> = [];
  const socket = {
    get readyState() {
      return readyState;
    },
    send(value: string) {
      sent.push(value);
    },
    close(code?: number, reason?: string) {
      closes.push({ code, reason });
      readyState = 3;
    },
    serializeAttachment(value: unknown) {
      attachment = value;
    },
    deserializeAttachment() {
      return attachment;
    },
  } as unknown as HibernatableWebSocket;
  return { socket, sent, closes, attachment: () => attachment };
}

function realtimeCommand(type: string, commandId: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, type, commandId, sentAt: NOW, payload });
}

test("GameRoomDO normalizes Matchmaker create payloads and restores SQLite state", async () => {
  const sql = new MemoryRoomSql();
  const runtime = makeContext(sql);
  const env = makeEnv();
  const room = new GameRoomDO(runtime.context, env, { now: () => NOW });
  const created = await room.fetch(createRequest());
  const body = (await created.json()) as { snapshot: { players: Record<string, unknown> } };

  assert.equal(created.status, 201);
  assert.deepEqual(body.snapshot.players.black, {
    userId: "user_black",
    playerId: "BLACK001",
    displayName: "Black Player",
    avatarUrl: null,
    color: "black",
    connected: false,
    pingMs: null,
  });
  assert.equal(runtime.alarm(), NOW + 10_000);
  assert.ok(sql.stateJson);

  const restored = new GameRoomDO(runtime.context, env, { now: () => NOW + 1 });
  const repeated = await restored.fetch(createRequest());
  assert.equal(repeated.status, 200);
});

test("GameRoomDO rejects an oversized UTF-8 frame before JSON parsing", async () => {
  const runtime = makeContext(new MemoryRoomSql());
  const room = new GameRoomDO(runtime.context, makeEnv(), { now: () => NOW });
  assert.equal((await room.fetch(createRequest())).status, 201);
  const client = makeGameSocket();
  const oversizedUnicode = "界".repeat(Math.floor(GAME_ROOM_MAX_MESSAGE_BYTES / 3) + 1);

  await room.webSocketMessage(client.socket, oversizedUnicode);

  assert.deepEqual(client.closes, [{ code: 1009, reason: "Realtime frame too large" }]);
  assert.equal(client.sent.length, 0);
});

test("GameRoomDO applies a persistent token bucket to every incoming command", async () => {
  const runtime = makeContext(new MemoryRoomSql());
  const room = new GameRoomDO(runtime.context, makeEnv(), { now: () => NOW });
  assert.equal((await room.fetch(createRequest())).status, 201);
  const client = makeGameSocket();

  for (let index = 0; index < 25; index += 1) {
    await room.webSocketMessage(client.socket, "{}");
  }

  assert.equal(client.closes.at(-1)?.code, 1008);
  assert.equal(client.closes.at(-1)?.reason, "Realtime rate limit exceeded");
  const attachment = client.attachment() as { rateLimits?: { commands?: { tokens?: number } } };
  assert.equal(attachment.rateLimits?.commands?.tokens, 0);
});

test("GameRoomDO independently throttles ping and resume floods", async () => {
  const runtime = makeContext(new MemoryRoomSql());
  const room = new GameRoomDO(runtime.context, makeEnv(), { now: () => NOW });
  assert.equal((await room.fetch(createRequest())).status, 201);

  const pingClient = makeGameSocket();
  for (let index = 0; index < 5; index += 1) {
    await room.webSocketMessage(
      pingClient.socket,
      realtimeCommand("ping", `ping_000${index}`, { clientNow: NOW }),
    );
  }
  assert.equal(pingClient.closes.at(-1)?.code, 1008);

  const resumeClient = makeGameSocket();
  for (let index = 0; index < 3; index += 1) {
    await room.webSocketMessage(
      resumeClient.socket,
      realtimeCommand("match.resume", `resume_0${index}`, {
        matchId: CREATE_PAYLOAD.matchId,
        lastSeenRevision: 0,
      }),
    );
  }
  assert.equal(resumeClient.closes.at(-1)?.code, 1008);
});
