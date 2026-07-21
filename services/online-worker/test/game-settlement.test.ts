import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../src/db/d1";
import { calculateEloChange, ratingKFactor, settleGame } from "../src/game-settlement";

const migration = readFileSync(
  fileURLToPath(new URL("../migrations/0001_initial.sql", import.meta.url)),
  "utf8",
);

class StatementAdapter implements D1PreparedStatementLike {
  private values: unknown[] = [];

  constructor(
    readonly db: DatabaseSync,
    readonly sql: string,
  ) {}

  bind(...values: unknown[]): D1PreparedStatementLike {
    const next = new StatementAdapter(this.db, this.sql);
    next.values = values;
    return next;
  }

  async first<T>(): Promise<T | null> {
    const prepared = this.db.prepare(this.sql);
    return (Reflect.apply(prepared.get, prepared, this.values) as T | undefined) ?? null;
  }

  async all<T>(): Promise<D1ResultLike<T>> {
    const prepared = this.db.prepare(this.sql);
    return { success: true, results: Reflect.apply(prepared.all, prepared, this.values) as T[] };
  }

  async run<T>(): Promise<D1ResultLike<T>> {
    const prepared = this.db.prepare(this.sql);
    const result = Reflect.apply(prepared.run, prepared, this.values) as {
      changes: number | bigint;
    };
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
}

class DatabaseAdapter implements D1DatabaseLike {
  constructor(readonly sqlite: DatabaseSync) {}

  prepare(sql: string): D1PreparedStatementLike {
    return new StatementAdapter(this.sqlite, sql);
  }

  async batch<T>(statements: D1PreparedStatementLike[]): Promise<Array<D1ResultLike<T>>> {
    const results: Array<D1ResultLike<T>> = [];
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const item of statements) results.push(await item.run<T>());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

function fixture(mode: "ranked" | "casual" | "friend") {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(migration);
  sqlite.exec(`
    INSERT INTO profiles
      (user_id, player_id, handle, handle_key, display_name)
    VALUES
      ('user_black', 'BLACK001', 'black', 'black', '黑方'),
      ('user_white', 'WHITE001', 'white', 'white', '白方');
    INSERT INTO player_mode_stats (user_id, mode)
    VALUES
      ('user_black', 'ranked'), ('user_black', 'casual'),
      ('user_white', 'ranked'), ('user_white', 'casual');
  `);
  sqlite.prepare(
    `INSERT INTO matches
      (id, match_key, mode, black_user_id, white_user_id, status, created_at, started_at)
     VALUES ('match_0001', 'match-key-0001', ?, 'user_black', 'user_white', 'active', 1000, 1100)`,
  ).run(mode);
  return { sqlite, db: new DatabaseAdapter(sqlite) };
}

function input(mode: "ranked" | "casual" | "friend") {
  return {
    matchId: "match_0001",
    mode,
    blackUserId: "user_black",
    whiteUserId: "user_white",
    result: "black_win" as const,
    blackScore: 35,
    whiteScore: 29,
    moveLog: [{ index: 19 }],
    finalPosition: { blackMask: "1", whiteMask: "2", turn: "white" as const },
    terminationReason: "board-full",
    finishedAt: 2000,
  };
}

test("ELO uses the locked provisional, standard, and master K factors", () => {
  assert.equal(ratingKFactor(1200, 9), 40);
  assert.equal(ratingKFactor(1200, 10), 24);
  assert.equal(ratingKFactor(1800, 0), 16);
  assert.equal(calculateEloChange(1200, 1200, 0, 1), 20);
});

test("ranked settlement archives once and never double-counts rating or win rate", async () => {
  const { sqlite, db } = fixture("ranked");
  const first = await settleGame(db, input("ranked"));
  assert.equal(first.alreadySettled, false);
  assert.equal(first.ratings?.black.delta, 20);
  assert.equal(first.ratings?.white.delta, -20);
  const repeat = await settleGame(db, input("ranked"));
  assert.equal(repeat.alreadySettled, true);

  const rankedRow = sqlite
    .prepare(
      `SELECT rating, games_played, wins, losses, draws
         FROM player_mode_stats WHERE user_id = 'user_black' AND mode = 'ranked'`,
    )
    .get();
  assert.deepEqual(
    rankedRow ? { ...rankedRow } : null,
    { rating: 1220, games_played: 1, wins: 1, losses: 0, draws: 0 },
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM rating_events").get()?.count,
    1,
  );
  sqlite.close();
});

test("casual updates only casual stats and friend rooms update neither stats category", async () => {
  const casual = fixture("casual");
  await settleGame(casual.db, input("casual"));
  assert.equal(
    casual.sqlite
      .prepare(
        "SELECT games_played FROM player_mode_stats WHERE user_id = 'user_black' AND mode = 'casual'",
      )
      .get()?.games_played,
    1,
  );
  assert.equal(
    casual.sqlite
      .prepare(
        "SELECT games_played FROM player_mode_stats WHERE user_id = 'user_black' AND mode = 'ranked'",
      )
      .get()?.games_played,
    0,
  );
  casual.sqlite.close();

  const friend = fixture("friend");
  await settleGame(friend.db, input("friend"));
  assert.equal(
    friend.sqlite.prepare("SELECT SUM(games_played) AS games FROM player_mode_stats").get()?.games,
    0,
  );
  assert.equal(friend.sqlite.prepare("SELECT status FROM matches").get()?.status, "completed");
  friend.sqlite.close();
});
