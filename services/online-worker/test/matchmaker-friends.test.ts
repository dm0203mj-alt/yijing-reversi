import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../src/db/d1";
import type {
  DurableObjectStateRuntime,
  DurableObjectStorageRuntime,
  HibernatingWebSocket,
  MatchmakerRuntimeEnv,
} from "../src/do-runtime";
import { MatchmakerCore } from "../src/matchmaker-core";
import { MatchmakerDO } from "../src/matchmaker-do";
import type { RoomSettlement } from "../src/game-room-core";

const NOW = 1_800_000_000_000;

class MemoryStatement implements D1PreparedStatementLike {
  constructor(
    private readonly database: DatabaseSync,
    private readonly query: string,
    private readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): MemoryStatement {
    return new MemoryStatement(this.database, this.query, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.database.prepare(this.query).get(...(this.values as never[]));
    return (row as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return {
      success: true,
      results: this.database.prepare(this.query).all(...(this.values as never[])) as T[],
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const result = this.database.prepare(this.query).run(...(this.values as never[]));
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
}

class MemoryD1 implements D1DatabaseLike {
  readonly sqlite = new DatabaseSync(":memory:");

  constructor() {
    this.sqlite.exec(
      readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"),
    );
  }

  prepare(query: string): MemoryStatement {
    return new MemoryStatement(this.sqlite, query);
  }

  async batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>> {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results: Array<D1ResultLike<T>> = [];
      for (const statement of statements) results.push(await statement.run<T>());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

class FakeStorage implements DurableObjectStorageRuntime {
  readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }

  async setAlarm(): Promise<void> {}
  async deleteAlarm(): Promise<void> {}
}

class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];

  constructor(private readonly attachment: Record<string, unknown>) {}

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  send(message: string): void {
    this.sent.push(JSON.parse(message) as Record<string, unknown>);
  }
}

function command(type: string, commandId: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, type, commandId, sentAt: NOW, payload });
}

test("MatchmakerDO validates, delivers, declines friend invites, and reports presence", async () => {
  const db = new MemoryD1();
  db.sqlite
    .prepare(
      `INSERT INTO profiles
        (user_id, player_id, handle, handle_key, display_name, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
    )
    .run("user_host", "PLAYER01", "host", "host", "Host Player");
  db.sqlite
    .prepare(
      `INSERT INTO profiles
        (user_id, player_id, handle, handle_key, display_name, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
    )
    .run("user_friend", "PLAYER02", "friend", "friend", "Friend Player");
  db.sqlite
    .prepare(
      `INSERT INTO friendships
        (id, user_low_id, user_high_id)
       VALUES ('friendship_1', 'user_friend', 'user_host')`,
    )
    .run();

  const hostSocket = new FakeSocket({
    version: 1,
    userId: "user_host",
    sessionId: "session_host",
    connectionId: "connection_host",
    purpose: "lobby",
  });
  const friendSocket = new FakeSocket({
    version: 1,
    userId: "user_friend",
    sessionId: "session_friend",
    connectionId: "connection_friend",
    purpose: "lobby",
  });
  const sockets = new Map<string, HibernatingWebSocket[]>([
    ["user:user_host", [hostSocket as unknown as HibernatingWebSocket]],
    ["user:user_friend", [friendSocket as unknown as HibernatingWebSocket]],
  ]);
  const state: DurableObjectStateRuntime = {
    id: { toString: () => "matchmaker-friends-test" },
    storage: new FakeStorage(),
    acceptWebSocket() {},
    getWebSockets(tag?: string) {
      return tag ? (sockets.get(tag) ?? []) : [...sockets.values()].flat();
    },
  };
  const env: MatchmakerRuntimeEnv = {
    DB: db,
    TICKET_SIGNING_SECRET: "x".repeat(64),
    GAME_ROOM: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 201 }) }),
    },
  };
  const core = new MatchmakerCore();
  const durableObject = new MatchmakerDO(state, env, {
    core,
    now: () => NOW,
    randomUUID: (() => {
      let sequence = 0;
      return () => `invite_${(++sequence).toString().padStart(4, "0")}`;
    })(),
  });

  const created = await durableObject.fetch(
    new Request("https://matchmaker.internal/internal/friend/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Yijing-Internal": "worker-api",
      },
      body: JSON.stringify({
        userId: "user_host",
        sessionId: "session_host",
        turnDurationMs: 30_000,
      }),
    }),
  );
  assert.equal(created.status, 201);
  const { roomCode } = (await created.json()) as { roomCode: string };

  await durableObject.webSocketMessage(
    hostSocket as unknown as HibernatingWebSocket,
    command("friend.invite", "command_0001", {
      playerId: "PLAYER02",
      roomCode,
      turnDurationMs: 30_000,
    }),
  );
  const received = friendSocket.sent.find((event) => event.type === "friend.invite.received");
  assert.ok(received);
  assert.deepEqual(received.payload, {
    inviteId: "invite_0001",
    roomCode,
    turnDurationMs: 30_000,
    from: { playerId: "PLAYER01", displayName: "Host Player", avatarUrl: null },
  });

  core.markMatch(["user_friend", "user_other"], "match_presence");
  await durableObject.webSocketMessage(
    hostSocket as unknown as HibernatingWebSocket,
    command("presence.query", "command_0002", {
      playerIds: ["PLAYER01", "PLAYER02", "MISSING1"],
    }),
  );
  const presence = hostSocket.sent.find((event) => event.type === "presence.snapshot");
  assert.deepEqual(presence?.payload, {
    players: [
      { playerId: "PLAYER01", status: "online" },
      { playerId: "PLAYER02", status: "playing" },
      { playerId: "MISSING1", status: "offline" },
    ],
  });

  await durableObject.webSocketMessage(
    friendSocket as unknown as HibernatingWebSocket,
    command("friend.invite.decline", "command_0003", { inviteId: "invite_0001" }),
  );
  const declined = hostSocket.sent.find((event) => event.type === "friend.invite.declined");
  assert.deepEqual(declined?.payload, {
    inviteId: "invite_0001",
    byPlayerId: "PLAYER02",
  });

  db.sqlite
    .exec("DROP TRIGGER blocks_remove_social_relationships");
  db.sqlite
    .prepare(
      `INSERT INTO blocks (id, blocker_user_id, blocked_user_id)
       VALUES ('block_1', 'user_friend', 'user_host')`,
    )
    .run();
  const receivedBefore = friendSocket.sent.filter(
    (event) => event.type === "friend.invite.received",
  ).length;
  await durableObject.webSocketMessage(
    hostSocket as unknown as HibernatingWebSocket,
    command("friend.invite", "command_0004", {
      playerId: "PLAYER02",
      roomCode,
      turnDurationMs: 30_000,
    }),
  );
  assert.equal(
    friendSocket.sent.filter((event) => event.type === "friend.invite.received").length,
    receivedBefore,
  );
  assert.equal(hostSocket.sent.at(-1)?.type, "command.reject");
  assert.equal((hostSocket.sent.at(-1)?.payload as Record<string, unknown>).code, "friend_invite_forbidden");

  await durableObject.webSocketMessage(
    hostSocket as unknown as HibernatingWebSocket,
    command("presence.query", "command_0005", { playerIds: ["PLAYER02"] }),
  );
  const blockedPresence = hostSocket.sent.filter(
    (event) => event.type === "presence.snapshot",
  ).at(-1);
  assert.deepEqual(blockedPresence?.payload, {
    players: [{ playerId: "PLAYER02", status: "offline" }],
  });

  db.sqlite.close();
});

test("cancelled settlement applies confirmation cooldown only once", async () => {
  const db = new MemoryD1();
  for (const [userId, playerId] of [
    ["user_black", "BLACK001"],
    ["user_white", "WHITE001"],
  ] as const) {
    db.sqlite
      .prepare(
        `INSERT INTO profiles
          (user_id, player_id, handle, handle_key, display_name, status)
         VALUES (?, ?, ?, ?, ?, 'active')`,
      )
      .run(userId, playerId, userId, userId, userId);
  }
  db.sqlite
    .prepare(
      `INSERT INTO matches
        (id, match_key, mode, black_user_id, white_user_id, status, created_at)
       VALUES ('match_cancel', 'match-cancel-001', 'ranked',
               'user_black', 'user_white', 'waiting', ?)`,
    )
    .run(NOW - 1000);

  const whiteSocket = new FakeSocket({
    version: 1,
    userId: "user_white",
    sessionId: "session_white",
    connectionId: "connection_white",
    purpose: "queue",
  });
  const state: DurableObjectStateRuntime = {
    id: { toString: () => "matchmaker-settlement-test" },
    storage: new FakeStorage(),
    acceptWebSocket() {},
    getWebSockets(tag?: string) {
      return tag === "user:user_white"
        ? [whiteSocket as unknown as HibernatingWebSocket]
        : [];
    },
  };
  const env: MatchmakerRuntimeEnv = {
    DB: db,
    TICKET_SIGNING_SECRET: "x".repeat(64),
    GAME_ROOM: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 201 }) }),
    },
  };
  const core = new MatchmakerCore();
  core.markMatch(["user_black", "user_white"], "match_cancel");
  const durableObject = new MatchmakerDO(state, env, {
    core,
    now: () => NOW,
    randomUUID: () => "event_0001",
  });
  const settlement: RoomSettlement = {
    matchId: "match_cancel",
    mode: "ranked",
    revision: 0,
    status: "cancelled",
    players: { blackUserId: "user_black", whiteUserId: "user_white" },
    confirmations: { black: true, white: false },
    blackMask: "34628173824",
    whiteMask: "68853694464",
    turn: "black",
    moveLog: [],
    result: {
      winner: null,
      black: 2,
      white: 2,
      reason: "cancelled",
      winnerUserId: null,
    },
    finishedAt: NOW,
  };
  const settleRequest = () =>
    new Request("https://matchmaker.internal/internal/settle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Yijing-Internal": "game-room",
      },
      body: JSON.stringify(settlement),
    });

  const first = await durableObject.fetch(settleRequest());
  assert.deepEqual(await first.json(), {
    settled: true,
    cancelled: true,
    alreadySettled: false,
  });
  assert.equal(core.cooldownUntil("user_black", NOW), null);
  assert.equal(core.cooldownUntil("user_white", NOW), NOW + 30_000);
  assert.equal(core.snapshot(NOW).cooldownStrikes?.[0]?.count, 1);
  assert.equal(
    whiteSocket.sent.filter(
      (event) =>
        event.type === "command.reject" &&
        (event.payload as Record<string, unknown>).code === "queue_cooldown",
    ).length,
    1,
  );

  const repeat = await durableObject.fetch(settleRequest());
  assert.deepEqual(await repeat.json(), {
    settled: true,
    cancelled: true,
    alreadySettled: true,
  });
  assert.equal(core.cooldownUntil("user_white", NOW), NOW + 30_000);
  assert.equal(core.snapshot(NOW).cooldownStrikes?.[0]?.count, 1);
  assert.equal(
    whiteSocket.sent.filter(
      (event) =>
        event.type === "command.reject" &&
        (event.payload as Record<string, unknown>).code === "queue_cooldown",
    ).length,
    1,
  );
  assert.equal(
    db.sqlite.prepare("SELECT status FROM matches WHERE id = 'match_cancel'").get()?.status,
    "aborted",
  );
  db.sqlite.close();
});
