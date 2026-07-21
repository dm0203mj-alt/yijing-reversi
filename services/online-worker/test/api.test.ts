import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { ApiError, handleApiRequest } from "../src/api";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../src/db/d1";
import { OnlineRepository } from "../src/db/repository";

const migrationPath = fileURLToPath(new URL("../migrations/0001_initial.sql", import.meta.url));
const migrationSql = readFileSync(migrationPath, "utf8");

class MemoryStatement implements D1PreparedStatementLike {
  constructor(
    readonly database: DatabaseSync,
    readonly query: string,
    readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): MemoryStatement {
    return new MemoryStatement(this.database, this.query, values);
  }

  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const row = this.database.prepare(this.query).get(...(this.values as never[])) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return (columnName ? row[columnName] : row) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const rows = this.database.prepare(this.query).all(...(this.values as never[])) as T[];
    return { success: true, results: rows };
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const result = this.database.prepare(this.query).run(...(this.values as never[]));
    return {
      success: true,
      results: [],
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
    };
  }
}

class MemoryD1 implements D1DatabaseLike {
  readonly sqlite = new DatabaseSync(":memory:");
  beforeBatch: (() => void) | null = null;

  constructor() {
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    this.sqlite.exec(migrationSql);
  }

  prepare(query: string): MemoryStatement {
    return new MemoryStatement(this.sqlite, query);
  }

  async batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>> {
    const beforeBatch = this.beforeBatch;
    this.beforeBatch = null;
    beforeBatch?.();
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results: Array<D1ResultLike<T>> = [];
      for (const statement of statements) {
        results.push(await statement.run<T>());
      }
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.sqlite.close();
  }
}

function setup() {
  const database = new MemoryD1();
  const playerIds = ["ALICE001", "BOB00001", "CAROL001", "DAVID001"];
  let record = 0;
  const repository = new OnlineRepository(database, {
    now: () => 1_700_000_000_000,
    playerId: () => playerIds.shift() ?? "EXTRA001",
    recordId: (prefix) => `${prefix}_${String(++record).padStart(4, "0")}`,
  });
  return { database, repository };
}

function api(
  repository: OnlineRepository,
  userId: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
  captureReportSnapshot?: (matchId: string) => Promise<unknown>,
  clerkBootstrap?: {
    username: string;
    displayName: string;
    avatarUrl: string | null;
    emailRecoveryEnabled: boolean;
  },
) {
  return handleApiRequest(
    new Request(`https://api.example.test${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
    {
      auth: { userId, sessionId: `session_${userId}` },
      repository,
      clerkBootstrap,
      captureReportSnapshot,
    },
  );
}

async function bootstrap(
  repository: OnlineRepository,
  userId: string,
  username: string,
  emailRecoveryEnabled = false,
) {
  return api(
    repository,
    userId,
    "POST",
    "/api/me/bootstrap",
    { displayName: username },
    undefined,
    {
      username,
      displayName: username,
      avatarUrl: null,
      emailRecoveryEnabled,
    },
  );
}

async function expectApiError(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test("bootstrap generates immutable player identity and exposes null win rates", async () => {
  const { database, repository } = setup();
  const created = (await bootstrap(repository, "user_alice", "Alice", true)) as {
    profile: {
      playerId: string;
      emailRecoveryEnabled: boolean;
      ranked: { winRate: number | null };
      casual: { winRate: number | null };
    };
  };
  assert.equal(created.profile.playerId, "ALICE001");
  assert.equal(created.profile.emailRecoveryEnabled, true);
  assert.equal(created.profile.ranked.winRate, null);
  assert.equal(created.profile.casual.winRate, null);

  const again = (await bootstrap(repository, "user_alice", "Changed")) as typeof created;
  assert.equal(again.profile.playerId, "ALICE001", "bootstrap must be idempotent");

  database.sqlite
    .prepare(
      `UPDATE player_mode_stats
          SET games_played = 4, wins = 3, losses = 1, draws = 0
        WHERE user_id = 'user_alice' AND mode = 'ranked'`,
    )
    .run();
  const me = (await api(repository, "user_alice", "GET", "/api/me")) as {
    profile: { ranked: { winRate: number | null } };
  };
  assert.equal(me.profile.ranked.winRate, 75);

  await expectApiError(
    api(repository, "user_alice", "PATCH", "/api/me", { playerId: "HACK0001" }),
    400,
    "validation_failed",
  );
  await expectApiError(
    api(repository, "user_alice", "PATCH", "/api/me", {
      avatarUrl: "https://tracker.example/pixel.png",
    }),
    400,
    "validation_failed",
  );
  const patched = (await api(repository, "user_alice", "PATCH", "/api/me", {
    displayName: "新名字",
  })) as { profile: { displayName: string; emailRecoveryEnabled: boolean; playerId: string } };
  assert.equal(patched.profile.displayName, "新名字");
  assert.equal(patched.profile.emailRecoveryEnabled, false);
  assert.equal(patched.profile.playerId, "ALICE001");
  database.close();
});

test("player discovery and friend lifecycle enforce direction and ownership", async () => {
  const { database, repository } = setup();
  await bootstrap(repository, "user_alice", "Alice");
  await bootstrap(repository, "user_bob", "Bob");
  await bootstrap(repository, "user_carol", "Carol");

  const search = (await api(repository, "user_alice", "GET", "/api/players/search?q=bob")) as {
    players: Array<{ playerId: string }>;
  };
  assert.deepEqual(search.players.map((player) => player.playerId), ["BOB00001"]);

  const sent = (await api(repository, "user_alice", "POST", "/api/friends/requests", {
    playerId: "BOB00001",
  })) as { request: { id: string } };
  await expectApiError(
    api(
      repository,
      "user_alice",
      "POST",
      `/api/friends/requests/${sent.request.id}/accept`,
    ),
    403,
    "forbidden",
  );

  const incoming = (await api(repository, "user_bob", "GET", "/api/friends/requests")) as {
    requests: Array<{ id: string; direction: string }>;
  };
  assert.equal(incoming.requests[0]?.direction, "incoming");
  await api(repository, "user_bob", "POST", `/api/friends/requests/${sent.request.id}/accept`);

  const friends = (await api(repository, "user_alice", "GET", "/api/friends")) as {
    friends: Array<{ player: { playerId: string } }>;
  };
  assert.equal(friends.friends[0]?.player.playerId, "BOB00001");
  await expectApiError(
    api(repository, "user_carol", "DELETE", "/api/friends/BOB00001"),
    404,
    "not_found",
  );

  const declined = (await api(repository, "user_alice", "POST", "/api/friends/requests", {
    playerId: "CAROL001",
  })) as { request: { id: string } };
  await api(
    repository,
    "user_carol",
    "POST",
    `/api/friends/requests/${declined.request.id}/decline`,
  );
  database.close();
});

test("blocking removes friendships, hides discovery, and only the blocker can undo it", async () => {
  const { database, repository } = setup();
  await bootstrap(repository, "user_alice", "Alice");
  await bootstrap(repository, "user_bob", "Bob");
  const sent = (await api(repository, "user_alice", "POST", "/api/friends/requests", {
    playerId: "BOB00001",
  })) as { request: { id: string } };
  await api(repository, "user_bob", "POST", `/api/friends/requests/${sent.request.id}/accept`);

  await api(repository, "user_alice", "POST", "/api/blocks", { playerId: "BOB00001" });
  const hidden = (await api(repository, "user_bob", "GET", "/api/players/search?q=alice")) as {
    players: unknown[];
  };
  assert.deepEqual(hidden.players, []);
  const aliceFriends = (await api(repository, "user_alice", "GET", "/api/friends")) as {
    friends: unknown[];
  };
  assert.deepEqual(aliceFriends.friends, []);

  await api(repository, "user_bob", "DELETE", "/api/blocks/ALICE001");
  const blocks = (await api(repository, "user_alice", "GET", "/api/blocks")) as {
    blocks: unknown[];
  };
  assert.equal(blocks.blocks.length, 1, "another user cannot remove the block");
  await api(repository, "user_alice", "DELETE", "/api/blocks/BOB00001");
  database.close();
});

test("accepting a friend request cannot race a newly inserted block", async () => {
  const { database, repository } = setup();
  await repository.bootstrapProfile("user_alice", {
    username: "Alice",
    displayName: "Alice",
    avatarUrl: null,
    emailRecoveryEnabled: false,
  });
  await repository.bootstrapProfile("user_bob", {
    username: "Bob",
    displayName: "Bob",
    avatarUrl: null,
    emailRecoveryEnabled: false,
  });
  const request = await repository.sendFriendRequest("user_alice", "BOB00001");

  database.beforeBatch = () => {
    database.sqlite
      .prepare(
        `INSERT INTO blocks (id, blocker_user_id, blocked_user_id, created_at)
         VALUES ('block_race', 'user_bob', 'user_alice', ?)`,
      )
      .run(1_700_000_000_001);
  };

  await expectApiError(
    repository.acceptFriendRequest("user_bob", request.id),
    403,
    "blocked_relationship",
  );
  assert.equal(
    database.sqlite.prepare("SELECT COUNT(*) AS count FROM friendships").get()?.count,
    0,
  );
  assert.equal(
    database.sqlite
      .prepare("SELECT status FROM friend_requests WHERE id = ?")
      .get(request.id)?.status,
    "cancelled",
  );
  database.close();
});

test("friend lists hide either direction of a block even for legacy inconsistent rows", async () => {
  const { database, repository } = setup();
  await repository.bootstrapProfile("user_alice", {
    username: "Alice",
    displayName: "Alice",
    avatarUrl: null,
    emailRecoveryEnabled: false,
  });
  await repository.bootstrapProfile("user_bob", {
    username: "Bob",
    displayName: "Bob",
    avatarUrl: null,
    emailRecoveryEnabled: false,
  });
  database.sqlite
    .prepare(
      `INSERT INTO friendships (id, user_low_id, user_high_id)
       VALUES ('legacy_friend', 'user_alice', 'user_bob')`,
    )
    .run();
  database.sqlite.exec("DROP TRIGGER blocks_remove_social_relationships");
  database.sqlite
    .prepare(
      `INSERT INTO blocks (id, blocker_user_id, blocked_user_id)
       VALUES ('legacy_block', 'user_bob', 'user_alice')`,
    )
    .run();

  assert.deepEqual(await repository.listFriends("user_alice"), []);
  assert.deepEqual(await repository.listFriends("user_bob"), []);
  database.close();
});

test("match history and reports never leak across participants", async () => {
  const { database, repository } = setup();
  await bootstrap(repository, "user_alice", "Alice");
  await bootstrap(repository, "user_bob", "Bob");
  await bootstrap(repository, "user_carol", "Carol");
  database.sqlite
    .prepare(
      `INSERT INTO matches
        (id, match_key, mode, black_user_id, white_user_id, status, move_log_json)
       VALUES ('match_001', 'match-key-001', 'casual', 'user_alice', 'user_bob',
               'active', '[{"ply":1,"square":"d3"}]')`,
    )
    .run();
  database.sqlite
    .prepare(
      `INSERT INTO chat_messages
        (id, match_id, sender_user_id, client_message_key, body)
       VALUES ('message_001', 'match_001', 'user_bob', 'message-key-001', '你好')`,
    )
    .run();

  const matches = (await api(repository, "user_alice", "GET", "/api/matches")) as {
    matches: Array<{ id: string; color: string; moveLog: unknown[] }>;
  };
  assert.equal(matches.matches[0]?.id, "match_001");
  assert.equal(matches.matches[0]?.color, "black");
  assert.equal(matches.matches[0]?.moveLog.length, 1);
  await expectApiError(
    api(repository, "user_carol", "GET", "/api/matches/match_001"),
    404,
    "not_found",
  );

  const report = (await api(
    repository,
    "user_alice",
    "POST",
    "/api/reports",
    {
      targetType: "chat_message",
      targetId: "message_001",
      reason: "abuse",
    },
    async (matchId) => ({
      matchId,
      revision: 7,
      blackMask: "34628173824",
      whiteMask: "68853694464",
    }),
  )) as { report: { id: string } };
  assert.ok(report.report.id);
  const reportSnapshot = database.sqlite
    .prepare("SELECT snapshot_json FROM reports WHERE id = ?")
    .get(report.report.id) as { snapshot_json: string };
  assert.deepEqual(JSON.parse(reportSnapshot.snapshot_json), {
    matchId: "match_001",
    revision: 7,
    blackMask: "34628173824",
    whiteMask: "68853694464",
  });
  await expectApiError(
    api(repository, "user_alice", "POST", "/api/reports", {
      targetType: "chat_message",
      targetId: "message_001",
      reason: "spam",
    }),
    409,
    "duplicate_report",
  );
  await expectApiError(
    api(repository, "user_carol", "POST", "/api/reports", {
      targetType: "chat_message",
      targetId: "message_001",
      reason: "abuse",
    }),
    404,
    "not_found",
  );
  const aliceReports = (await api(repository, "user_alice", "GET", "/api/reports")) as {
    reports: unknown[];
  };
  const bobReports = (await api(repository, "user_bob", "GET", "/api/reports")) as {
    reports: unknown[];
  };
  assert.equal(aliceReports.reports.length, 1);
  assert.equal(bobReports.reports.length, 0);
  database.close();
});
