import assert from "node:assert/strict";
import test from "node:test";

import {
  LEGACY_PROFILE_STORAGE_KEY,
  MAX_RECENT_GAMES,
  PROFILE_RECOVERY_STORAGE_KEY,
  PROFILE_SCHEMA_VERSION,
  PROFILE_STORAGE_KEY,
  createDefaultProfile,
  loadProfile,
  migrateProfile,
  saveProfile,
  validateProfile,
  type SavedGameSnapshot,
  type StorageLike,
} from "../lib/reversi/storage";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const NOW = 1_800_000_000_000;

function savedGame(): SavedGameSnapshot {
  return {
    gameId: "game-7",
    black: "34628173824",
    white: "68853694464",
    turn: "black",
    status: "playing",
    consecutivePasses: 0,
    history: [
      {
        kind: "move",
        player: "black",
        move: {
          index: 19,
          row: 2,
          col: 3,
          player: "black",
          flipped: [27],
          notation: "D3",
        },
        before: {
          black: "34628173824",
          white: "68853694464",
          turn: "black",
          status: "playing",
          consecutivePasses: 0,
          result: null,
        },
        autoPassed: null,
      },
    ],
    result: null,
    mode: "ai",
    difficulty: "master",
    timerMode: "challenge",
    playerColor: "black",
    timeRemaining: { black: 24_000, white: 30_000 },
    startedAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
  };
}

test("returns an SSR-safe default when storage is explicitly unavailable", () => {
  const profile = loadProfile({ storage: null, now: () => NOW });

  assert.equal(profile.schemaVersion, PROFILE_SCHEMA_VERSION);
  assert.equal(profile.updatedAt, NOW);
  assert.equal(profile.profile.settings.difficulty, "advanced");
  assert.equal(profile.profile.currentGame, null);
});

test("migrates the legacy key while preserving stats, the current game, and the newest 20 summaries", () => {
  const storage = new MemoryStorage();
  const recentGames = Array.from({ length: 25 }, (_, index) => ({
    id: `old-${index}`,
    endedAt: NOW - (25 - index) * 1_000,
    mode: "ai",
    difficulty: index % 2 === 0 ? "expert" : "master",
    color: "white",
    winner: index % 3 === 0 ? "draw" : "white",
    black: 23,
    white: 41,
    moveCount: 60,
  }));
  const legacy = {
    settings: {
      mode: "ai",
      difficulty: "expert",
      timer: "30s",
      color: "white",
      soundEnabled: false,
    },
    statistics: {
      beginner: { win: 4, loss: 2, draw: 1 },
      expert: { wins: 8, losses: 3, draws: 2 },
      master: { wins: 1, losses: 5, draws: 0 },
    },
    history: recentGames,
    activeGame: savedGame(),
  };
  const rawLegacy = JSON.stringify(legacy);
  storage.setItem(LEGACY_PROFILE_STORAGE_KEY, rawLegacy);

  const loaded = loadProfile({ storage, now: () => NOW });

  assert.equal(loaded.profile.settings.difficulty, "advanced");
  assert.equal(loaded.profile.settings.timerMode, "challenge");
  assert.equal(loaded.profile.settings.muted, true);
  assert.deepEqual(loaded.profile.stats.easy, { wins: 4, losses: 2, draws: 1 });
  assert.deepEqual(loaded.profile.stats.advanced, {
    wins: 8,
    losses: 3,
    draws: 2,
  });
  assert.equal(loaded.profile.currentGame?.black, savedGame().black);
  assert.equal(loaded.profile.currentGame?.history[0]?.move?.notation, "D3");
  assert.equal(loaded.profile.recentGames.length, MAX_RECENT_GAMES);
  assert.equal(loaded.profile.recentGames[0]?.id, "old-5");
  assert.equal(loaded.profile.recentGames.at(-1)?.id, "old-24");

  const stableRaw = storage.getItem(PROFILE_STORAGE_KEY);
  assert.ok(stableRaw);
  assert.equal(validateProfile(JSON.parse(stableRaw)), true);
  assert.equal(storage.getItem(LEGACY_PROFILE_STORAGE_KEY), rawLegacy);
});

test("repairs partial current data without discarding recoverable statistics", () => {
  const migrated = migrateProfile(
    {
      schemaVersion: 1,
      updatedAt: "broken",
      profile: {
        settings: { difficulty: "master", volume: 7 },
        stats: {
          easy: { wins: 12, losses: -4, draws: 2 },
          advanced: "broken",
          master: { win: 3, loss: 1, draw: 4 },
        },
        recentGames: [{ nonsense: true }],
        currentGame: { black: "not-a-bitboard" },
      },
    },
    NOW,
  );

  assert.equal(migrated.updatedAt, NOW);
  assert.equal(migrated.profile.settings.difficulty, "master");
  assert.equal(migrated.profile.settings.volume, 1);
  assert.deepEqual(migrated.profile.stats.easy, {
    wins: 12,
    losses: 0,
    draws: 2,
  });
  assert.deepEqual(migrated.profile.stats.master, {
    wins: 3,
    losses: 1,
    draws: 4,
  });
  assert.equal(migrated.profile.currentGame, null);
  assert.deepEqual(migrated.profile.recentGames, []);
  assert.equal(validateProfile(migrated), true);
});

test("backs up malformed migration input and starts with defaults", () => {
  const storage = new MemoryStorage();
  const malformed = "{ definitely-not-json";
  storage.setItem(PROFILE_STORAGE_KEY, malformed);

  const loaded = loadProfile({ storage, now: () => NOW });
  const recoveryRaw = storage.getItem(PROFILE_RECOVERY_STORAGE_KEY);

  assert.equal(loaded.profile.stats.easy.wins, 0);
  assert.ok(recoveryRaw);
  assert.deepEqual(JSON.parse(recoveryRaw), {
    savedAt: NOW,
    sourceKey: PROFILE_STORAGE_KEY,
    raw: malformed,
  });
  assert.equal(storage.getItem(PROFILE_STORAGE_KEY), malformed);
});

test("does not overwrite or delete a profile created by a future schema", () => {
  const storage = new MemoryStorage();
  const futureRaw = JSON.stringify({
    schemaVersion: PROFILE_SCHEMA_VERSION + 5,
    updatedAt: NOW,
    profile: { newShape: true },
  });
  storage.setItem(PROFILE_STORAGE_KEY, futureRaw);

  const loaded = loadProfile({ storage, now: () => NOW + 1 });
  const attemptedSave = saveProfile(createDefaultProfile(NOW + 2), {
    storage,
    now: () => NOW + 2,
  });

  assert.equal(loaded.profile.settings.difficulty, "advanced");
  assert.equal(attemptedSave, false);
  assert.equal(storage.getItem(PROFILE_STORAGE_KEY), futureRaw);
  assert.equal(storage.getItem(PROFILE_RECOVERY_STORAGE_KEY), null);
});

test("saveProfile accepts profile data, canonicalizes it, and updates its timestamp", () => {
  const storage = new MemoryStorage();
  const source = createDefaultProfile(NOW);
  source.profile.settings.volume = 0.35;
  source.profile.currentGame = savedGame();

  assert.equal(
    saveProfile(source.profile, { storage, now: () => NOW + 500 }),
    true,
  );

  const raw = storage.getItem(PROFILE_STORAGE_KEY);
  assert.ok(raw);
  const parsed: unknown = JSON.parse(raw);
  assert.equal(validateProfile(parsed), true);
  if (!validateProfile(parsed)) assert.fail("saved value was not canonical");
  assert.equal(parsed.updatedAt, NOW + 500);
  assert.equal(parsed.profile.settings.volume, 0.35);
  assert.equal(parsed.profile.currentGame?.gameId, "game-7");
});
