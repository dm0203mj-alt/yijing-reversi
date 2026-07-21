import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { makeReportTargetKey, makeUserPair, normalizeLookupKey } from "../src/db/keys";

const migrationPath = fileURLToPath(new URL("../migrations/0001_initial.sql", import.meta.url));
const migrationSql = readFileSync(migrationPath, "utf8");

function createDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(migrationSql);
  return db;
}

function insertProfile(
  db: DatabaseSync,
  userId: string,
  handle = userId,
  handleKey = normalizeLookupKey(handle),
  playerId = userId
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8)
    .padEnd(8, "0"),
) {
  db.prepare(
    `INSERT INTO profiles (user_id, player_id, handle, handle_key, display_name)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(userId, playerId, handle, handleKey, handle);
}

test("migration creates the exact normalized online data model", () => {
  const db = createDb();
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all()
    .map((row) => String(row.name));

  assert.deepEqual(tables, [
    "admin_actions",
    "blocks",
    "chat_messages",
    "friend_requests",
    "friendships",
    "matches",
    "player_mode_stats",
    "profiles",
    "rating_events",
    "reports",
  ]);
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);

  const matchColumns = db.prepare("PRAGMA table_info(matches)").all();
  const moveLog = matchColumns.find((column) => column.name === "move_log_json");
  assert.ok(moveLog, "matches must retain the full move log");
  assert.equal(moveLog.notnull, 1);
  assert.equal(moveLog.dflt_value, "'[]'");

  const profileColumns = db.prepare("PRAGMA table_info(profiles)").all();
  assert.ok(profileColumns.some((column) => column.name === "player_id" && column.notnull === 1));
  assert.ok(
    profileColumns.some(
      (column) => column.name === "email_recovery_enabled" && column.dflt_value === "0",
    ),
  );

  const ratingIndexes = db.prepare("PRAGMA index_list(rating_events)").all();
  assert.ok(
    ratingIndexes.some((index) => index.unique === 1),
    "rating_events.match_id must have a unique index",
  );
  db.close();
});

test("initial migration can be reapplied without deleting existing rows", () => {
  const db = createDb();
  insertProfile(db, "user_repeat", "repeat", "repeat", "REPEAT01");

  assert.doesNotThrow(() => db.exec(migrationSql));
  const row = db
    .prepare("SELECT player_id, display_name FROM profiles WHERE user_id = ?")
    .get("user_repeat");
  assert.deepEqual({ ...row }, { player_id: "REPEAT01", display_name: "repeat" });
  db.close();
});

test("key helpers produce canonical handles, pairs, and report targets", () => {
  assert.equal(normalizeLookupKey("  ＡＬＩＣＥ  "), "alice");
  assert.deepEqual(makeUserPair("user_z", "user_a"), {
    userLowId: "user_a",
    userHighId: "user_z",
  });
  assert.equal(makeReportTargetKey("chat_message", " MSG_001 "), "chat_message:msg_001");
  assert.throws(() => makeUserPair("same_user", "same_user"), /distinct/);
});

test("profiles enforce immutable public IDs, recovery booleans, and unique handle keys", () => {
  const db = createDb();
  insertProfile(db, "user_a", "Alice", "alice");

  assert.throws(
    () => insertProfile(db, "user_b", "ALICE", "alice"),
    /UNIQUE constraint failed: profiles\.handle_key/,
  );
  assert.throws(
    () => insertProfile(db, "user_c", "Carol", "Carol"),
    /CHECK constraint failed: profiles_handle_key_normalized/,
  );
  assert.throws(
    () => insertProfile(db, "user_d", "David", "david", "USERA000"),
    /UNIQUE constraint failed: profiles\.player_id/,
  );
  assert.throws(
    () => insertProfile(db, "user_e", "Eve", "eve", "short"),
    /CHECK constraint failed: profiles_player_id_format/,
  );
  assert.throws(
    () =>
      db
        .prepare("UPDATE profiles SET player_id = 'NEWID000' WHERE user_id = 'user_a'")
        .run(),
    /profiles\.player_id is immutable/,
  );
  assert.throws(
    () =>
      db
        .prepare("UPDATE profiles SET email_recovery_enabled = 2 WHERE user_id = 'user_a'")
        .run(),
    /CHECK constraint failed: profiles_email_recovery_boolean/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          "UPDATE profiles SET avatar_url = 'https://tracker.example/pixel.png' WHERE user_id = 'user_a'",
        )
        .run(),
    /profiles\.avatar_url must use a Clerk image host|profiles_avatar_clerk_host/,
  );
  assert.doesNotThrow(() =>
    db
      .prepare(
        "UPDATE profiles SET avatar_url = 'https://img.clerk.com/user/avatar.png' WHERE user_id = 'user_a'",
      )
      .run(),
  );
  db.close();
});

test("friend requests and friendships store one sorted row per user pair", () => {
  const db = createDb();
  insertProfile(db, "user_a");
  insertProfile(db, "user_b");
  insertProfile(db, "user_c");

  db.prepare(
    `INSERT INTO friend_requests
      (id, user_low_id, user_high_id, requested_by_user_id)
     VALUES ('request_1', 'user_a', 'user_b', 'user_b')`,
  ).run();

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO friend_requests
            (id, user_low_id, user_high_id, requested_by_user_id)
           VALUES ('request_2', 'user_b', 'user_a', 'user_b')`,
        )
        .run(),
    /CHECK constraint failed: friend_requests_sorted_pair/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO friend_requests
            (id, user_low_id, user_high_id, requested_by_user_id)
           VALUES ('request_3', 'user_a', 'user_b', 'user_a')`,
        )
        .run(),
    /UNIQUE constraint failed: friend_requests\.user_low_id, friend_requests\.user_high_id/,
  );

  db.prepare(
    `INSERT INTO friendships
      (id, user_low_id, user_high_id, created_from_request_id)
     VALUES ('friendship_1', 'user_a', 'user_b', 'request_1')`,
  ).run();
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO friendships (id, user_low_id, user_high_id)
           VALUES ('friendship_2', 'user_b', 'user_a')`,
        )
        .run(),
    /CHECK constraint failed: friendships_sorted_pair/,
  );

  db.prepare(
    `INSERT INTO blocks (id, blocker_user_id, blocked_user_id)
     VALUES ('block_1', 'user_a', 'user_c')`,
  ).run();
  db.prepare(
    `INSERT INTO blocks (id, blocker_user_id, blocked_user_id)
     VALUES ('block_2', 'user_c', 'user_a')`,
  ).run();
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO blocks (id, blocker_user_id, blocked_user_id)
           VALUES ('block_3', 'user_a', 'user_c')`,
        )
        .run(),
    /UNIQUE constraint failed: blocks\.blocker_user_id, blocks\.blocked_user_id/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO blocks (id, blocker_user_id, blocked_user_id)
           VALUES ('block_4', 'user_a', 'user_a')`,
        )
        .run(),
    /CHECK constraint failed: blocks_distinct_users/,
  );
  db.close();
});

test("blocking atomically removes social rows and prevents blocked friendships", () => {
  const db = createDb();
  insertProfile(db, "user_a");
  insertProfile(db, "user_b");

  db.prepare(
    `INSERT INTO friend_requests
      (id, user_low_id, user_high_id, requested_by_user_id, created_at, updated_at)
     VALUES ('request_race', 'user_a', 'user_b', 'user_a', 1000, 1000)`,
  ).run();
  db.prepare(
    `INSERT INTO friendships
      (id, user_low_id, user_high_id, created_from_request_id)
     VALUES ('friendship_race', 'user_a', 'user_b', 'request_race')`,
  ).run();

  db.prepare(
    `INSERT INTO blocks (id, blocker_user_id, blocked_user_id, created_at)
     VALUES ('block_race', 'user_b', 'user_a', 2000)`,
  ).run();

  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM friendships").get()?.count,
    0,
    "the block insertion must remove an existing friendship in the same transaction",
  );
  assert.deepEqual(
    {
      ...db
        .prepare("SELECT status, responded_at FROM friend_requests WHERE id = 'request_race'")
        .get(),
    },
    { status: "cancelled", responded_at: 2000 },
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO friendships (id, user_low_id, user_high_id)
           VALUES ('friendship_after_block', 'user_a', 'user_b')`,
        )
        .run(),
    /friendship pair is blocked/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `UPDATE friend_requests
              SET status = 'pending', responded_at = NULL, updated_at = 3000
            WHERE id = 'request_race'`,
        )
        .run(),
    /friend request pair is blocked/,
  );
  db.close();
});

test("mode stats allow only ranked/casual and keep totals internally consistent", () => {
  const db = createDb();
  insertProfile(db, "user_a");

  db.prepare(
    `INSERT INTO player_mode_stats
      (user_id, mode, rating, peak_rating, games_played, wins, losses, draws)
     VALUES ('user_a', 'ranked', 1220, 1250, 3, 2, 1, 0)`,
  ).run();
  db.prepare(
    `INSERT INTO player_mode_stats (user_id, mode)
     VALUES ('user_a', 'casual')`,
  ).run();

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO player_mode_stats (user_id, mode)
           VALUES ('user_a', 'blitz')`,
        )
        .run(),
    /CHECK constraint failed: player_mode_stats_mode_normalized/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO player_mode_stats
            (user_id, mode, games_played, wins, losses, draws)
           VALUES ('user_a', 'ranked', 2, 2, 1, 0)`,
        )
        .run(),
    /(?:UNIQUE constraint failed|CHECK constraint failed)/,
  );
  db.close();
});

test("matches require a JSON move log and unique normalized match key", () => {
  const db = createDb();
  insertProfile(db, "user_a");
  insertProfile(db, "user_b");

  db.prepare(
    `INSERT INTO matches
      (id, match_key, room_code, mode, turn_duration_ms,
       black_user_id, white_user_id, status, result,
       winner_user_id, black_score, white_score, move_count, move_log_json,
       created_at, started_at, finished_at)
     VALUES
      ('match_1', 'match-key-0001', 'ROOM01', 'ranked', 15000,
       'user_a', 'user_b', 'completed',
       'black_win', 'user_a', 34, 30, 1, '[{"ply":1,"square":"d3"}]',
       1000, 1100, 1200)`,
  ).run();

  const row = db
    .prepare(
      "SELECT move_log_json, room_code, turn_duration_ms FROM matches WHERE id = 'match_1'",
    )
    .get();
  assert.deepEqual(JSON.parse(String(row?.move_log_json)), [{ ply: 1, square: "d3" }]);
  assert.equal(row?.room_code, "ROOM01");
  assert.equal(row?.turn_duration_ms, 15000);

  db.prepare(
    `INSERT INTO matches
      (id, match_key, room_code, mode, turn_duration_ms, black_user_id, white_user_id)
     VALUES ('match_friend', 'match-friend-01', 'FRND01', 'friend', 60000, 'user_a', 'user_b')`,
  ).run();

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, mode, black_user_id, white_user_id)
           VALUES ('match_2', 'match-key-0001', 'casual', 'user_a', 'user_b')`,
        )
        .run(),
    /UNIQUE constraint failed: matches\.match_key/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, room_code, mode, black_user_id, white_user_id)
           VALUES ('match_room_dup', 'match-room-dup', 'ROOM01', 'friend', 'user_a', 'user_b')`,
        )
        .run(),
    /UNIQUE constraint failed: matches\.room_code/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, room_code, mode, black_user_id, white_user_id)
           VALUES ('match_bad_room', 'match-bad-room', 'room02', 'friend', 'user_a', 'user_b')`,
        )
        .run(),
    /CHECK constraint failed: matches_room_code_format/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, mode, turn_duration_ms, black_user_id, white_user_id)
           VALUES ('match_bad_timer', 'match-bad-timer', 'casual', 45000, 'user_a', 'user_b')`,
        )
        .run(),
    /CHECK constraint failed: matches_turn_duration_value/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, mode, black_user_id, white_user_id, move_log_json)
           VALUES ('match_3', 'match-key-0003', 'ranked', 'user_a', 'user_b', '{}')`,
        )
        .run(),
    /CHECK constraint failed: matches_move_log_json/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, mode, black_user_id, white_user_id)
           VALUES ('match_4', 'match-key-0004', 'blitz', 'user_a', 'user_b')`,
        )
        .run(),
    /CHECK constraint failed: matches_mode_normalized/,
  );
  db.close();
});

test("one rating event atomically records both sides of a match settlement", () => {
  const db = createDb();
  insertProfile(db, "user_a");
  insertProfile(db, "user_b");
  db.prepare(
    `INSERT INTO matches
      (id, match_key, mode, black_user_id, white_user_id)
     VALUES ('match_1', 'match-key-0001', 'ranked', 'user_a', 'user_b')`,
  ).run();

  db.prepare(
    `INSERT INTO rating_events
      (id, match_id, black_user_id, white_user_id,
       black_rating_before, black_rating_after, black_rating_delta,
       white_rating_before, white_rating_after, white_rating_delta)
     VALUES
      ('rating_1', 'match_1', 'user_a', 'user_b',
       1200, 1216, 16, 1200, 1184, -16)`,
  ).run();

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO rating_events
            (id, match_id, black_user_id, white_user_id,
             black_rating_before, black_rating_after, black_rating_delta,
             white_rating_before, white_rating_after, white_rating_delta)
           VALUES
            ('rating_2', 'match_1', 'user_a', 'user_b',
             1216, 1220, 4, 1184, 1180, -4)`,
        )
        .run(),
    /UNIQUE constraint failed: rating_events\.match_id/,
  );
  db.prepare(
    `INSERT INTO matches
      (id, match_key, mode, black_user_id, white_user_id)
     VALUES ('match_2', 'match-key-0002', 'ranked', 'user_a', 'user_b')`,
  ).run();
  db.prepare(
    `INSERT INTO rating_events
      (id, match_id, black_user_id, white_user_id,
       black_rating_before, black_rating_after, black_rating_delta,
       white_rating_before, white_rating_after, white_rating_delta)
     VALUES
      ('rating_3', 'match_2', 'user_a', 'user_b',
       1200, 1216, 16, 1200, 1190, -10)`,
  ).run();
  assert.equal(
    db.prepare("SELECT white_rating_delta FROM rating_events WHERE id = 'rating_3'").get()
      ?.white_rating_delta,
    -10,
    "players with different K factors may have non-zero-sum rounded deltas",
  );
  db.close();
});

test("chat, reports, and admin actions are idempotent and normalized", () => {
  const db = createDb();
  insertProfile(db, "user_a");
  insertProfile(db, "user_b");
  insertProfile(db, "user_admin");
  db.prepare(
    `INSERT INTO matches
      (id, match_key, mode, black_user_id, white_user_id)
     VALUES ('match_1', 'match-key-0001', 'casual', 'user_a', 'user_b')`,
  ).run();

  db.prepare(
    `INSERT INTO chat_messages
      (id, match_id, sender_user_id, client_message_key, body)
     VALUES ('message_1', 'match_1', 'user_a', 'client-msg-0001', '好棋')`,
  ).run();
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO chat_messages
            (id, match_id, sender_user_id, client_message_key, body)
           VALUES ('message_2', 'match_1', 'user_a', 'client-msg-0001', '重试')`,
        )
        .run(),
    /UNIQUE constraint failed: chat_messages\.match_id, chat_messages\.sender_user_id, chat_messages\.client_message_key/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO chat_messages
            (id, match_id, sender_user_id, client_message_key, body)
           VALUES ('message_long', 'match_1', 'user_a', 'client-msg-long', ?)`,
        )
        .run("字".repeat(81)),
    /CHECK constraint failed: chat_messages_body_shape/,
  );

  db.prepare(
    `INSERT INTO reports
      (id, reporter_user_id, reported_user_id, target_type, target_id, target_key,
       context_match_id, reason_key)
     VALUES
      ('report_1', 'user_b', 'user_a', 'chat_message', 'message_1',
       'chat_message:message_1', 'match_1', 'abuse')`,
  ).run();
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO reports
            (id, reporter_user_id, target_type, target_id, target_key, reason_key)
           VALUES
            ('report_2', 'user_b', 'chat_message', 'message_1',
             'chat_message:message_1', 'spam')`,
        )
        .run(),
    /UNIQUE constraint failed: reports\.reporter_user_id, reports\.target_key/,
  );

  db.prepare(
    `INSERT INTO admin_actions
      (id, request_key, admin_user_id, action_type, target_type, target_id,
       report_id, metadata_json)
     VALUES
      ('action_1', 'admin-request-0001', 'user_admin', 'hide_message',
       'chat_message', 'message_1', 'report_1', '{"reason":"abuse"}')`,
  ).run();
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO admin_actions
            (id, request_key, admin_user_id, action_type, target_type, target_id)
           VALUES
            ('action_2', 'admin-request-0001', 'user_admin', 'hide_message',
             'chat_message', 'message_1')`,
        )
        .run(),
    /UNIQUE constraint failed: admin_actions\.request_key/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO admin_actions
            (id, request_key, admin_user_id, action_type, target_type, target_id, metadata_json)
           VALUES
            ('action_3', 'admin-request-0003', 'user_admin', 'hide_message',
             'chat_message', 'message_1', '{bad json')`,
        )
        .run(),
    /CHECK constraint failed: admin_actions_metadata_json/,
  );
  db.close();
});

test("foreign keys reject orphaned social and match records", () => {
  const db = createDb();
  insertProfile(db, "user_a");

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO friendships (id, user_low_id, user_high_id)
           VALUES ('friendship_1', 'missing_user', 'user_a')`,
        )
        .run(),
    /FOREIGN KEY constraint failed/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO matches
            (id, match_key, mode, black_user_id, white_user_id)
           VALUES ('match_1', 'match-key-0001', 'casual', 'user_a', 'missing_user')`,
        )
        .run(),
    /FOREIGN KEY constraint failed/,
  );
  db.close();
});
