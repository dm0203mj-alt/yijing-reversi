import assert from "node:assert/strict";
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
import {
  MatchmakerCore,
  MatchmakerError,
  QUEUE_COOLDOWNS_MS,
  RANKED_MAX_RANGE,
} from "../src/matchmaker-core";
import { MatchmakerDO, SqlTicketNonceStore } from "../src/matchmaker-do";

const allowPair = () => true;

function joinInput(
  userId: string,
  elo: number,
  now: number,
  mode: "ranked" | "casual" = "ranked",
) {
  return {
    userId,
    sessionId: `session_${userId}`,
    connectionId: `connection_${userId}`,
    mode,
    authoritativeElo: elo,
    hasActiveMatch: false,
    now,
  } as const;
}

test("ranked range expands by 50 every 10s and requires both players to be compatible", async () => {
  const core = new MatchmakerCore();
  const first = await core.join(joinInput("user_a", 1200, 0), allowPair);
  assert.equal(first.nextAlarmAt, 10_000);

  const second = await core.join(joinInput("user_b", 1360, 0), allowPair);
  assert.equal(second.matches.length, 0, "160 Elo is outside both initial ±100 ranges");
  assert.equal((await core.alarm(10_000, allowPair)).matches.length, 0);
  const expanded = await core.alarm(20_000, allowPair);
  assert.equal(expanded.matches.length, 1);
  assert.equal(expanded.nextAlarmAt, null, "an immediate match leaves no queue alarm");

  const bilateral = new MatchmakerCore();
  await bilateral.join(joinInput("veteran", 1200, 0), allowPair);
  await bilateral.alarm(60_000, allowPair);
  assert.equal(bilateral.searchRange("veteran", 60_000), RANKED_MAX_RANGE);
  const newcomer = await bilateral.join(joinInput("newcomer", 1400, 60_000), allowPair);
  assert.equal(
    newcomer.matches.length,
    0,
    "the veteran's ±400 range must not override the newcomer's ±100 range",
  );
  assert.equal((await bilateral.alarm(70_000, allowPair)).matches.length, 0);
  assert.equal((await bilateral.alarm(80_000, allowPair)).matches.length, 1);
});

test("casual matching is FIFO among compatible players", async () => {
  const core = new MatchmakerCore();
  await core.join(joinInput("oldest", 1200, 0, "casual"), () => false);
  await core.join(joinInput("blocked", 1200, 1, "casual"), () => false);
  const result = await core.join(joinInput("compatible", 1200, 2, "casual"), (first, second) => {
    return first.userId === "oldest" && second.userId === "compatible";
  });
  assert.deepEqual(
    result.matches.map((pair) => [pair.first.userId, pair.second.userId]),
    [["oldest", "compatible"]],
  );
  assert.equal(core.queuedEntry("blocked")?.userId, "blocked");
});

test("duplicate tabs, active matches, and 30s/2m/10m cooldowns are enforced", async () => {
  const core = new MatchmakerCore();
  await core.join(joinInput("user_a", 1200, 0), allowPair);
  await assert.rejects(
    core.join(
      { ...joinInput("user_a", 1200, 1), connectionId: "another_tab" },
      allowPair,
    ),
    (error: unknown) => error instanceof MatchmakerError && error.code === "already_queued",
  );

  const active = new MatchmakerCore();
  await assert.rejects(
    active.join({ ...joinInput("user_b", 1200, 0), hasActiveMatch: true }, allowPair),
    (error: unknown) => error instanceof MatchmakerError && error.code === "active_match",
  );

  for (const level of ["short", "medium", "long"] as const) {
    const cooled = new MatchmakerCore();
    const result = cooled.applyCooldown("user_c", level, 5_000);
    assert.equal(result.retryAfterMs, QUEUE_COOLDOWNS_MS[level]);
    await assert.rejects(
      cooled.join(joinInput("user_c", 1200, result.until - 1), allowPair),
      (error: unknown) => error instanceof MatchmakerError && error.code === "queue_cooldown",
    );
  }
});

test("confirmation failures escalate cooldowns and survive snapshots", () => {
  const core = new MatchmakerCore();
  assert.equal(core.applyProgressiveCooldown("user_a", 1_000).level, "short");
  assert.equal(core.applyProgressiveCooldown("user_a", 40_000).level, "medium");
  const restored = new MatchmakerCore(core.snapshot(40_000));
  assert.equal(restored.applyProgressiveCooldown("user_a", 200_000).level, "long");
  restored.clearCooldownFailures("user_a");
  assert.equal(restored.applyProgressiveCooldown("user_a", 900_000).level, "short");
});

test("an empty queue causes the Durable Object to delete rather than schedule an alarm", async () => {
  const storage = new FakeStorage();
  const state: DurableObjectStateRuntime = {
    id: { toString: () => "matchmaker-test" },
    storage,
    acceptWebSocket() {},
    getWebSockets(): HibernatingWebSocket[] {
      return [];
    },
  };
  const neverDb: D1DatabaseLike = {
    prepare(): D1PreparedStatementLike {
      throw new Error("empty alarm must not query D1");
    },
    async batch<T = Record<string, unknown>>(): Promise<Array<D1ResultLike<T>>> {
      throw new Error("empty alarm must not query D1");
    },
  };
  const env: MatchmakerRuntimeEnv = {
    DB: neverDb,
    TICKET_SIGNING_SECRET: "x".repeat(32),
    GAME_ROOM: {
      idFromName(value) {
        return value;
      },
      get() {
        throw new Error("empty alarm must not create a room");
      },
    },
  };
  const durableObject = new MatchmakerDO(state, env, {
    core: new MatchmakerCore(),
    now: () => 10_000,
  });
  await durableObject.alarm();
  assert.equal(storage.setAlarmCalls.length, 0);
  assert.equal(storage.deleteAlarmCalls, 1);
});

test("SQL ticket nonce consumption is atomic and one-time", async () => {
  const db = new MemoryD1();
  const store = new SqlTicketNonceStore(db, () => 1_000_000);
  assert.equal(await store.consumeOnce("nonce-000000000000000000000000000001", 2_000), true);
  assert.equal(await store.consumeOnce("nonce-000000000000000000000000000001", 2_000), false);
  db.sqlite.close();
});

class FakeStorage implements DurableObjectStorageRuntime {
  readonly values = new Map<string, unknown>();
  readonly setAlarmCalls: number[] = [];
  deleteAlarmCalls = 0;

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }

  async setAlarm(value: number | Date): Promise<void> {
    this.setAlarmCalls.push(value instanceof Date ? value.getTime() : value);
  }

  async deleteAlarm(): Promise<void> {
    this.deleteAlarmCalls += 1;
  }
}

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
