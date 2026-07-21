-- Initial normalized schema for the online Reversi service.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY NOT NULL,
  player_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  handle_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  bio TEXT,
  email_recovery_enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  last_seen_at INTEGER,
  CONSTRAINT profiles_user_id_shape CHECK (length(trim(user_id)) BETWEEN 3 AND 255),
  CONSTRAINT profiles_player_id_format CHECK (
    length(player_id) = 8
    AND player_id = upper(trim(player_id))
    AND player_id NOT GLOB '*[^A-Z0-9]*'
  ),
  CONSTRAINT profiles_handle_shape CHECK (
    handle = trim(handle) AND length(handle) BETWEEN 2 AND 32
  ),
  CONSTRAINT profiles_handle_key_normalized CHECK (
    handle_key = lower(trim(handle_key)) AND length(handle_key) BETWEEN 2 AND 32
  ),
  CONSTRAINT profiles_display_name_shape CHECK (
    display_name = trim(display_name) AND length(display_name) BETWEEN 1 AND 48
  ),
  CONSTRAINT profiles_avatar_clerk_host CHECK (
    avatar_url IS NULL
    OR avatar_url LIKE 'https://img.clerk.com/%'
    OR avatar_url LIKE 'https://images.clerk.dev/%'
  ),
  CONSTRAINT profiles_bio_shape CHECK (bio IS NULL OR length(bio) <= 160),
  CONSTRAINT profiles_email_recovery_boolean CHECK (email_recovery_enabled IN (0, 1)),
  CONSTRAINT profiles_status_value CHECK (status IN ('active', 'suspended', 'deleted')),
  CONSTRAINT profiles_timestamps_order CHECK (
    updated_at >= created_at
    AND (last_seen_at IS NULL OR last_seen_at >= created_at)
  ),
  CONSTRAINT profiles_player_id_unique UNIQUE (player_id),
  CONSTRAINT profiles_handle_key_unique UNIQUE (handle_key)
);

CREATE TRIGGER IF NOT EXISTS profiles_player_id_immutable
BEFORE UPDATE OF player_id ON profiles
WHEN NEW.player_id <> OLD.player_id
BEGIN
  SELECT RAISE(ABORT, 'profiles.player_id is immutable');
END;

-- Defense in depth for databases created before the inline CHECK existed.
UPDATE profiles
SET avatar_url = NULL
WHERE avatar_url IS NOT NULL
  AND avatar_url NOT LIKE 'https://img.clerk.com/%'
  AND avatar_url NOT LIKE 'https://images.clerk.dev/%';

CREATE TRIGGER IF NOT EXISTS profiles_avatar_insert_clerk_only
BEFORE INSERT ON profiles
WHEN NEW.avatar_url IS NOT NULL
  AND NEW.avatar_url NOT LIKE 'https://img.clerk.com/%'
  AND NEW.avatar_url NOT LIKE 'https://images.clerk.dev/%'
BEGIN
  SELECT RAISE(ABORT, 'profiles.avatar_url must use a Clerk image host');
END;

CREATE TRIGGER IF NOT EXISTS profiles_avatar_update_clerk_only
BEFORE UPDATE OF avatar_url ON profiles
WHEN NEW.avatar_url IS NOT NULL
  AND NEW.avatar_url NOT LIKE 'https://img.clerk.com/%'
  AND NEW.avatar_url NOT LIKE 'https://images.clerk.dev/%'
BEGIN
  SELECT RAISE(ABORT, 'profiles.avatar_url must use a Clerk image host');
END;

CREATE INDEX IF NOT EXISTS profiles_status_last_seen_idx ON profiles (status, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY NOT NULL,
  user_low_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  user_high_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  requested_by_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  responded_at INTEGER,
  CONSTRAINT friend_requests_sorted_pair CHECK (user_low_id < user_high_id),
  CONSTRAINT friend_requests_requester_is_member CHECK (
    requested_by_user_id IN (user_low_id, user_high_id)
  ),
  CONSTRAINT friend_requests_status_value CHECK (
    status IN ('pending', 'accepted', 'declined', 'cancelled')
  ),
  CONSTRAINT friend_requests_response_state CHECK (
    (status = 'pending' AND responded_at IS NULL)
    OR (status <> 'pending' AND responded_at IS NOT NULL)
  ),
  CONSTRAINT friend_requests_timestamps_order CHECK (
    updated_at >= created_at
    AND (responded_at IS NULL OR responded_at >= created_at)
  ),
  CONSTRAINT friend_requests_pair_unique UNIQUE (user_low_id, user_high_id)
);

CREATE INDEX IF NOT EXISTS friend_requests_low_status_idx
  ON friend_requests (user_low_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS friend_requests_high_status_idx
  ON friend_requests (user_high_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS friendships (
  id TEXT PRIMARY KEY NOT NULL,
  user_low_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  user_high_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  created_from_request_id TEXT UNIQUE
    REFERENCES friend_requests(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CONSTRAINT friendships_sorted_pair CHECK (user_low_id < user_high_id),
  CONSTRAINT friendships_pair_unique UNIQUE (user_low_id, user_high_id)
);

CREATE INDEX IF NOT EXISTS friendships_low_created_idx
  ON friendships (user_low_id, created_at DESC);
CREATE INDEX IF NOT EXISTS friendships_high_created_idx
  ON friendships (user_high_id, created_at DESC);

CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY NOT NULL,
  blocker_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  blocked_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CONSTRAINT blocks_distinct_users CHECK (blocker_user_id <> blocked_user_id),
  CONSTRAINT blocks_direction_unique UNIQUE (blocker_user_id, blocked_user_id)
);

CREATE INDEX IF NOT EXISTS blocks_blocked_user_idx ON blocks (blocked_user_id, created_at DESC);

-- Keep the friendship/block invariant inside SQLite so concurrent API requests
-- cannot create a friendship after either player has blocked the other.
CREATE TRIGGER IF NOT EXISTS friendships_insert_requires_unblocked_pair
BEFORE INSERT ON friendships
WHEN EXISTS (
  SELECT 1 FROM blocks
   WHERE (blocker_user_id = NEW.user_low_id AND blocked_user_id = NEW.user_high_id)
      OR (blocker_user_id = NEW.user_high_id AND blocked_user_id = NEW.user_low_id)
)
BEGIN
  SELECT RAISE(ABORT, 'friendship pair is blocked');
END;

CREATE TRIGGER IF NOT EXISTS friendships_update_requires_unblocked_pair
BEFORE UPDATE OF user_low_id, user_high_id ON friendships
WHEN EXISTS (
  SELECT 1 FROM blocks
   WHERE (blocker_user_id = NEW.user_low_id AND blocked_user_id = NEW.user_high_id)
      OR (blocker_user_id = NEW.user_high_id AND blocked_user_id = NEW.user_low_id)
)
BEGIN
  SELECT RAISE(ABORT, 'friendship pair is blocked');
END;

CREATE TRIGGER IF NOT EXISTS friend_requests_insert_requires_unblocked_pair
BEFORE INSERT ON friend_requests
WHEN NEW.status = 'pending' AND EXISTS (
  SELECT 1 FROM blocks
   WHERE (blocker_user_id = NEW.user_low_id AND blocked_user_id = NEW.user_high_id)
      OR (blocker_user_id = NEW.user_high_id AND blocked_user_id = NEW.user_low_id)
)
BEGIN
  SELECT RAISE(ABORT, 'friend request pair is blocked');
END;

CREATE TRIGGER IF NOT EXISTS friend_requests_update_requires_unblocked_pair
BEFORE UPDATE OF status, user_low_id, user_high_id ON friend_requests
WHEN NEW.status = 'pending' AND EXISTS (
  SELECT 1 FROM blocks
   WHERE (blocker_user_id = NEW.user_low_id AND blocked_user_id = NEW.user_high_id)
      OR (blocker_user_id = NEW.user_high_id AND blocked_user_id = NEW.user_low_id)
)
BEGIN
  SELECT RAISE(ABORT, 'friend request pair is blocked');
END;

-- Blocking is the winning operation if it races an accepted request. The
-- cleanup runs in the same SQLite transaction as the block insertion.
CREATE TRIGGER IF NOT EXISTS blocks_remove_social_relationships
AFTER INSERT ON blocks
BEGIN
  DELETE FROM friendships
   WHERE user_low_id = MIN(NEW.blocker_user_id, NEW.blocked_user_id)
     AND user_high_id = MAX(NEW.blocker_user_id, NEW.blocked_user_id);

  UPDATE friend_requests
     SET status = 'cancelled',
         updated_at = MAX(updated_at, NEW.created_at),
         responded_at = MAX(created_at, NEW.created_at)
   WHERE user_low_id = MIN(NEW.blocker_user_id, NEW.blocked_user_id)
     AND user_high_id = MAX(NEW.blocker_user_id, NEW.blocked_user_id)
     AND status = 'pending';
END;

CREATE TABLE IF NOT EXISTS player_mode_stats (
  user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  mode TEXT NOT NULL,
  rating INTEGER NOT NULL DEFAULT 1200,
  peak_rating INTEGER NOT NULL DEFAULT 1200,
  games_played INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  current_streak INTEGER NOT NULL DEFAULT 0,
  best_win_streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CONSTRAINT player_mode_stats_mode_normalized CHECK (
    mode = lower(trim(mode)) AND mode IN ('ranked', 'casual')
  ),
  CONSTRAINT player_mode_stats_rating_range CHECK (
    rating BETWEEN 0 AND 5000 AND peak_rating BETWEEN rating AND 5000
  ),
  CONSTRAINT player_mode_stats_counts_nonnegative CHECK (
    games_played >= 0
    AND wins >= 0
    AND losses >= 0
    AND draws >= 0
    AND best_win_streak >= 0
  ),
  CONSTRAINT player_mode_stats_totals_match CHECK (
    games_played = wins + losses + draws
  ),
  PRIMARY KEY (user_id, mode)
);

CREATE INDEX IF NOT EXISTS player_mode_stats_leaderboard_idx
  ON player_mode_stats (mode, rating DESC, games_played DESC, user_id);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY NOT NULL,
  match_key TEXT NOT NULL,
  room_code TEXT,
  mode TEXT NOT NULL,
  turn_duration_ms INTEGER NOT NULL DEFAULT 30000,
  black_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  white_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'waiting',
  result TEXT,
  winner_user_id TEXT REFERENCES profiles(user_id) ON DELETE RESTRICT,
  black_score INTEGER,
  white_score INTEGER,
  move_count INTEGER NOT NULL DEFAULT 0,
  move_log_json TEXT NOT NULL DEFAULT '[]',
  final_position TEXT,
  termination_reason TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  started_at INTEGER,
  finished_at INTEGER,
  CONSTRAINT matches_key_normalized CHECK (
    match_key = lower(trim(match_key)) AND length(match_key) BETWEEN 8 AND 96
  ),
  CONSTRAINT matches_room_code_format CHECK (
    room_code IS NULL
    OR (
      length(room_code) = 6
      AND room_code = upper(trim(room_code))
      AND room_code NOT GLOB '*[^A-Z0-9]*'
    )
  ),
  CONSTRAINT matches_mode_normalized CHECK (
    mode = lower(trim(mode)) AND mode IN ('ranked', 'casual', 'friend')
  ),
  CONSTRAINT matches_turn_duration_value CHECK (
    turn_duration_ms IN (15000, 30000, 60000)
  ),
  CONSTRAINT matches_players_distinct CHECK (black_user_id <> white_user_id),
  CONSTRAINT matches_status_value CHECK (
    status IN ('waiting', 'active', 'completed', 'aborted')
  ),
  CONSTRAINT matches_result_value CHECK (
    result IS NULL OR result IN ('black_win', 'white_win', 'draw', 'aborted')
  ),
  CONSTRAINT matches_score_pair CHECK (
    (black_score IS NULL AND white_score IS NULL)
    OR (
      black_score BETWEEN 0 AND 64
      AND white_score BETWEEN 0 AND 64
      AND black_score + white_score BETWEEN 4 AND 64
    )
  ),
  CONSTRAINT matches_move_count_range CHECK (move_count BETWEEN 0 AND 60),
  CONSTRAINT matches_move_log_json CHECK (
    json_valid(move_log_json) AND json_type(move_log_json) = 'array'
  ),
  CONSTRAINT matches_result_winner_consistent CHECK (
    (result IS NULL AND winner_user_id IS NULL)
    OR (result = 'black_win' AND winner_user_id = black_user_id)
    OR (result = 'white_win' AND winner_user_id = white_user_id)
    OR (result IN ('draw', 'aborted') AND winner_user_id IS NULL)
  ),
  CONSTRAINT matches_status_result_consistent CHECK (
    (status IN ('waiting', 'active') AND result IS NULL AND finished_at IS NULL)
    OR (
      status = 'completed'
      AND result IN ('black_win', 'white_win', 'draw')
      AND finished_at IS NOT NULL
    )
    OR (status = 'aborted' AND result = 'aborted' AND finished_at IS NOT NULL)
  ),
  CONSTRAINT matches_timestamps_order CHECK (
    (started_at IS NULL OR started_at >= created_at)
    AND (
      finished_at IS NULL
      OR (started_at IS NOT NULL AND finished_at >= started_at)
    )
  ),
  CONSTRAINT matches_key_unique UNIQUE (match_key),
  CONSTRAINT matches_room_code_unique UNIQUE (room_code)
);

CREATE INDEX IF NOT EXISTS matches_black_created_idx ON matches (black_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS matches_white_created_idx ON matches (white_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS matches_status_created_idx ON matches (status, created_at DESC);

CREATE TABLE IF NOT EXISTS rating_events (
  id TEXT PRIMARY KEY NOT NULL,
  match_id TEXT NOT NULL UNIQUE REFERENCES matches(id) ON DELETE CASCADE,
  black_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  white_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  black_rating_before INTEGER NOT NULL,
  black_rating_after INTEGER NOT NULL,
  black_rating_delta INTEGER NOT NULL,
  white_rating_before INTEGER NOT NULL,
  white_rating_after INTEGER NOT NULL,
  white_rating_delta INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CONSTRAINT rating_events_players_distinct CHECK (black_user_id <> white_user_id),
  CONSTRAINT rating_events_rating_range CHECK (
    black_rating_before BETWEEN 0 AND 5000
    AND black_rating_after BETWEEN 0 AND 5000
    AND white_rating_before BETWEEN 0 AND 5000
    AND white_rating_after BETWEEN 0 AND 5000
  ),
  CONSTRAINT rating_events_black_delta_consistent CHECK (
    black_rating_after = black_rating_before + black_rating_delta
  ),
  CONSTRAINT rating_events_white_delta_consistent CHECK (
    white_rating_after = white_rating_before + white_rating_delta
  )
);

CREATE INDEX IF NOT EXISTS rating_events_black_created_idx
  ON rating_events (black_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rating_events_white_created_idx
  ON rating_events (white_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY NOT NULL,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  sender_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  client_message_key TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'visible',
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  edited_at INTEGER,
  CONSTRAINT chat_messages_client_key_normalized CHECK (
    client_message_key = lower(trim(client_message_key))
    AND length(client_message_key) BETWEEN 8 AND 96
  ),
  CONSTRAINT chat_messages_body_shape CHECK (
    body = trim(body) AND length(body) BETWEEN 1 AND 80
  ),
  CONSTRAINT chat_messages_status_value CHECK (
    status IN ('visible', 'hidden', 'deleted')
  ),
  CONSTRAINT chat_messages_timestamps_order CHECK (
    edited_at IS NULL OR edited_at >= created_at
  ),
  CONSTRAINT chat_messages_client_unique UNIQUE (
    match_id,
    sender_user_id,
    client_message_key
  )
);

CREATE INDEX IF NOT EXISTS chat_messages_match_created_idx
  ON chat_messages (match_id, created_at, id);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY NOT NULL,
  reporter_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  reported_user_id TEXT REFERENCES profiles(user_id) ON DELETE RESTRICT,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  context_match_id TEXT REFERENCES matches(id) ON DELETE SET NULL,
  reason_key TEXT NOT NULL,
  details TEXT,
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  assigned_admin_user_id TEXT REFERENCES profiles(user_id) ON DELETE SET NULL,
  resolution_note TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  resolved_at INTEGER,
  CONSTRAINT reports_target_type_value CHECK (
    target_type IN ('user', 'match', 'chat_message')
  ),
  CONSTRAINT reports_target_key_normalized CHECK (
    target_key = target_type || ':' || target_id
    AND target_key = lower(trim(target_key))
  ),
  CONSTRAINT reports_reason_key_normalized CHECK (
    reason_key = lower(trim(reason_key))
    AND reason_key IN ('abuse', 'cheating', 'spam', 'inappropriate_name', 'other')
  ),
  CONSTRAINT reports_not_self_target CHECK (
    reported_user_id IS NULL OR reported_user_id <> reporter_user_id
  ),
  CONSTRAINT reports_details_shape CHECK (
    details IS NULL OR (details = trim(details) AND length(details) <= 1000)
  ),
  CONSTRAINT reports_snapshot_json CHECK (json_valid(snapshot_json)),
  CONSTRAINT reports_status_value CHECK (
    status IN ('open', 'reviewing', 'resolved', 'dismissed')
  ),
  CONSTRAINT reports_resolution_consistent CHECK (
    (status IN ('open', 'reviewing') AND resolved_at IS NULL)
    OR (status IN ('resolved', 'dismissed') AND resolved_at IS NOT NULL)
  ),
  CONSTRAINT reports_timestamps_order CHECK (
    updated_at >= created_at
    AND (resolved_at IS NULL OR resolved_at >= created_at)
  ),
  CONSTRAINT reports_reporter_target_unique UNIQUE (reporter_user_id, target_key)
);

CREATE INDEX IF NOT EXISTS reports_status_created_idx ON reports (status, created_at, id);
CREATE INDEX IF NOT EXISTS reports_reported_user_idx ON reports (reported_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_actions (
  id TEXT PRIMARY KEY NOT NULL,
  request_key TEXT NOT NULL,
  admin_user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE RESTRICT,
  action_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  report_id TEXT REFERENCES reports(id) ON DELETE SET NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CONSTRAINT admin_actions_request_key_normalized CHECK (
    request_key = lower(trim(request_key)) AND length(request_key) BETWEEN 8 AND 96
  ),
  CONSTRAINT admin_actions_type_normalized CHECK (
    action_type = lower(trim(action_type)) AND length(action_type) BETWEEN 3 AND 64
  ),
  CONSTRAINT admin_actions_target_normalized CHECK (
    target_type = lower(trim(target_type))
    AND target_id = lower(trim(target_id))
    AND length(target_type) BETWEEN 3 AND 32
    AND length(target_id) BETWEEN 3 AND 96
  ),
  CONSTRAINT admin_actions_metadata_json CHECK (json_valid(metadata_json)),
  CONSTRAINT admin_actions_request_unique UNIQUE (request_key)
);

CREATE INDEX IF NOT EXISTS admin_actions_admin_created_idx
  ON admin_actions (admin_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_actions_target_created_idx
  ON admin_actions (target_type, target_id, created_at DESC);
