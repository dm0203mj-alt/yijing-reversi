/**
 * Browser persistence for 弈境·黑白.
 *
 * This module deliberately owns JSON-safe persistence types instead of importing
 * the bigint-based rules engine. UI code should serialize engine state at this
 * boundary and hydrate it again after loading.
 */

export const PROFILE_STORAGE_KEY = "yijing-reversi:profile";
export const LEGACY_PROFILE_STORAGE_KEY = "yijing-reversi:v1";
export const PROFILE_RECOVERY_STORAGE_KEY =
  "yijing-reversi:profile:recovery";
export const PROFILE_SCHEMA_VERSION = 1 as const;
export const MAX_RECENT_GAMES = 20;

export type StoredPlayer = "black" | "white";
export type StoredGameMode = "ai" | "local";
export type StoredDifficulty = "easy" | "advanced" | "master";
export type StoredTimerMode = "casual" | "challenge";
export type StoredPlayerColor = StoredPlayer | "random";
export type StoredWinner = StoredPlayer | "draw";

export interface StoredMoveSnapshot {
  index: number;
  row: number;
  col: number;
  player: StoredPlayer;
  flipped: number[];
  notation: string;
}

export interface StoredGameResultSnapshot {
  winner: StoredWinner;
  black: number;
  white: number;
  margin: number;
  reason?: "board-full" | "no-moves" | "resign" | "timeout";
}

export interface StoredPositionSnapshot {
  black: string;
  white: string;
  turn: StoredPlayer;
  status: "playing" | "finished";
  consecutivePasses: number;
  result: StoredGameResultSnapshot | null;
}

export interface StoredHistoryEntry {
  kind: "move" | "pass";
  player: StoredPlayer;
  move: StoredMoveSnapshot | null;
  before: StoredPositionSnapshot;
  autoPassed: StoredPlayer | null;
}

/** JSON-safe representation of an in-progress game. */
export interface SavedGameSnapshot extends StoredPositionSnapshot {
  gameId: string;
  history: StoredHistoryEntry[];
  mode: StoredGameMode;
  difficulty: StoredDifficulty;
  timerMode: StoredTimerMode;
  playerColor: StoredPlayerColor;
  timeRemaining: { black: number; white: number } | null;
  startedAt: number;
  updatedAt: number;
}

export interface StoredSettings {
  mode: StoredGameMode;
  difficulty: StoredDifficulty;
  timerMode: StoredTimerMode;
  playerColor: StoredPlayerColor;
  muted: boolean;
  volume: number;
}

export interface StoredStatLine {
  wins: number;
  losses: number;
  draws: number;
}

export type StoredDifficultyStats = Record<
  StoredDifficulty,
  StoredStatLine
>;

export interface RecentGameSummary {
  id: string;
  playedAt: number;
  mode: StoredGameMode;
  difficulty: StoredDifficulty;
  playerColor: StoredPlayerColor;
  winner: StoredWinner;
  blackScore: number;
  whiteScore: number;
  moves: number;
  durationMs?: number;
}

export interface StoredProfile {
  settings: StoredSettings;
  stats: StoredDifficultyStats;
  recentGames: RecentGameSummary[];
  currentGame: SavedGameSnapshot | null;
}

export interface StoredProfileEnvelope {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  updatedAt: number;
  profile: StoredProfile;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ProfileStorageOptions {
  /** Pass null to explicitly disable persistence (useful for SSR and tests). */
  storage?: StorageLike | null;
  now?: () => number;
}

interface RecoveryBackup {
  savedAt: number;
  sourceKey: string;
  raw: string;
}

type UnknownRecord = Record<string, unknown>;

const DIFFICULTIES: StoredDifficulty[] = ["easy", "advanced", "master"];
const UINT64_DECIMAL = /^(?:0|[1-9]\d{0,19})$/;
const UINT64_MAX = BigInt("18446744073709551615");

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonNegativeInteger(value: unknown, fallback = 0): number {
  return isFiniteNumber(value) && value >= 0 ? Math.floor(value) : fallback;
}

function safeTimestamp(value: unknown, fallback: number): number {
  return isFiniteNumber(value) && value >= 0 ? Math.floor(value) : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function asPlayer(value: unknown): StoredPlayer | null {
  return value === "black" || value === "white" ? value : null;
}

function asMode(value: unknown): StoredGameMode | null {
  return value === "ai" || value === "local" ? value : null;
}

function asDifficulty(value: unknown): StoredDifficulty | null {
  if (value === "easy" || value === "advanced" || value === "master") {
    return value;
  }
  // Early prototypes used these labels. Keep them migratable.
  if (value === "beginner") return "easy";
  if (value === "expert") return "advanced";
  return null;
}

function asTimerMode(value: unknown): StoredTimerMode | null {
  if (value === "casual" || value === "challenge") return value;
  if (value === "timed" || value === "30s") return "challenge";
  return null;
}

function asPlayerColor(value: unknown): StoredPlayerColor | null {
  return value === "black" || value === "white" || value === "random"
    ? value
    : null;
}

function asWinner(value: unknown): StoredWinner | null {
  return value === "black" || value === "white" || value === "draw"
    ? value
    : null;
}

function normalizeBitboard(value: unknown): string | null {
  let candidate: string;
  if (typeof value === "string") {
    candidate = value;
  } else if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  ) {
    candidate = String(value);
  } else if (typeof value === "bigint" && value >= BigInt(0)) {
    candidate = value.toString(10);
  } else {
    return null;
  }

  if (!UINT64_DECIMAL.test(candidate)) return null;
  try {
    return BigInt(candidate) <= UINT64_MAX ? candidate : null;
  } catch {
    return null;
  }
}

export function createDefaultProfile(now = Date.now()): StoredProfileEnvelope {
  const emptyLine = (): StoredStatLine => ({ wins: 0, losses: 0, draws: 0 });

  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    updatedAt: now,
    profile: {
      settings: {
        mode: "ai",
        difficulty: "advanced",
        timerMode: "casual",
        playerColor: "black",
        muted: false,
        volume: 0.72,
      },
      stats: {
        easy: emptyLine(),
        advanced: emptyLine(),
        master: emptyLine(),
      },
      recentGames: [],
      currentGame: null,
    },
  };
}

function normalizeSettings(value: unknown): StoredSettings {
  const defaults = createDefaultProfile(0).profile.settings;
  if (!isRecord(value)) return defaults;

  const volume = isFiniteNumber(value.volume)
    ? clamp(value.volume, 0, 1)
    : defaults.volume;
  const legacySoundEnabled = value.soundEnabled;

  return {
    mode: asMode(value.mode) ?? defaults.mode,
    difficulty: asDifficulty(value.difficulty) ?? defaults.difficulty,
    timerMode:
      asTimerMode(value.timerMode ?? value.timer) ?? defaults.timerMode,
    playerColor:
      asPlayerColor(value.playerColor ?? value.color) ?? defaults.playerColor,
    muted:
      typeof value.muted === "boolean"
        ? value.muted
        : typeof legacySoundEnabled === "boolean"
          ? !legacySoundEnabled
          : defaults.muted,
    volume,
  };
}

function normalizeStatLine(value: unknown): StoredStatLine {
  if (!isRecord(value)) return { wins: 0, losses: 0, draws: 0 };
  return {
    wins: nonNegativeInteger(value.wins ?? value.win),
    losses: nonNegativeInteger(value.losses ?? value.loss),
    draws: nonNegativeInteger(value.draws ?? value.draw),
  };
}

function normalizeStats(value: unknown): StoredDifficultyStats {
  const record = isRecord(value) ? value : {};
  return {
    easy: normalizeStatLine(record.easy ?? record.beginner),
    advanced: normalizeStatLine(record.advanced ?? record.expert),
    master: normalizeStatLine(record.master),
  };
}

function normalizeMove(value: unknown): StoredMoveSnapshot | null {
  if (!isRecord(value)) return null;
  const index = nonNegativeInteger(value.index, -1);
  const player = asPlayer(value.player);
  if (index < 0 || index > 63 || !player || !Array.isArray(value.flipped)) {
    return null;
  }

  const flipped = value.flipped
    .filter(
      (item): item is number =>
        typeof item === "number" &&
        Number.isInteger(item) &&
        item >= 0 &&
        item <= 63,
    )
    .map(Number);

  return {
    index,
    row: clamp(nonNegativeInteger(value.row, Math.floor(index / 8)), 0, 7),
    col: clamp(nonNegativeInteger(value.col, index % 8), 0, 7),
    player,
    flipped,
    notation:
      typeof value.notation === "string"
        ? value.notation.slice(0, 8)
        : `${String.fromCharCode(65 + (index % 8))}${Math.floor(index / 8) + 1}`,
  };
}

function normalizeResult(value: unknown): StoredGameResultSnapshot | null {
  if (!isRecord(value)) return null;
  const winner = asWinner(value.winner);
  if (!winner) return null;

  const black = clamp(nonNegativeInteger(value.black), 0, 64);
  const white = clamp(nonNegativeInteger(value.white), 0, 64);
  const reasons = ["board-full", "no-moves", "resign", "timeout"] as const;
  const reason = reasons.find((candidate) => candidate === value.reason);

  return {
    winner,
    black,
    white,
    margin: Math.abs(black - white),
    ...(reason ? { reason } : {}),
  };
}

function normalizeTimeRemaining(
  value: unknown,
): SavedGameSnapshot["timeRemaining"] {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  if (!isFiniteNumber(value.black) || !isFiniteNumber(value.white)) return null;
  return {
    black: Math.max(0, Math.floor(value.black)),
    white: Math.max(0, Math.floor(value.white)),
  };
}

function normalizePositionSnapshot(value: unknown): StoredPositionSnapshot | null {
  if (!isRecord(value)) return null;
  const black = normalizeBitboard(value.black);
  const white = normalizeBitboard(value.white);
  const turn = asPlayer(value.turn);
  if (!black || !white || !turn) return null;

  return {
    black,
    white,
    turn,
    status: value.status === "finished" ? "finished" : "playing",
    consecutivePasses: clamp(nonNegativeInteger(value.consecutivePasses), 0, 2),
    result: normalizeResult(value.result),
  };
}

function normalizeHistoryEntry(value: unknown): StoredHistoryEntry | null {
  if (!isRecord(value)) return null;
  const kind = value.kind === "pass" ? "pass" : value.kind === "move" ? "move" : null;
  const player = asPlayer(value.player);
  const before = normalizePositionSnapshot(value.before);
  if (!kind || !player || !before) return null;

  const move = kind === "move" ? normalizeMove(value.move) : null;
  if (kind === "move" && !move) return null;

  return {
    kind,
    player,
    move,
    before,
    autoPassed: asPlayer(value.autoPassed),
  };
}

function normalizeSavedGame(
  value: unknown,
  now: number,
): SavedGameSnapshot | null {
  if (!isRecord(value)) return null;

  const position = normalizePositionSnapshot(value);
  const mode = asMode(value.mode);
  const difficulty = asDifficulty(value.difficulty);
  const timerMode = asTimerMode(value.timerMode ?? value.timer);
  const playerColor = asPlayerColor(value.playerColor ?? value.color);
  const history = Array.isArray(value.history)
    ? value.history
        .map(normalizeHistoryEntry)
        .filter((entry) => entry !== null)
    : [];

  if (
    !position ||
    !mode ||
    !difficulty ||
    !timerMode ||
    !playerColor
  ) {
    return null;
  }

  const gameId =
    typeof value.gameId === "string" && value.gameId.trim()
      ? value.gameId.slice(0, 120)
      : `restored-${now}`;

  return {
    ...position,
    gameId,
    history,
    mode,
    difficulty,
    timerMode,
    playerColor,
    timeRemaining: normalizeTimeRemaining(
      value.timeRemaining ?? value.remainingMs ?? null,
    ),
    startedAt: safeTimestamp(value.startedAt, now),
    updatedAt: safeTimestamp(value.updatedAt, now),
  };
}

function normalizeRecentGame(
  value: unknown,
  index: number,
  now: number,
): RecentGameSummary | null {
  if (!isRecord(value)) return null;

  const winner = asWinner(value.winner ?? value.result);
  if (!winner) return null;

  const idValue = value.id ?? value.gameId;
  const id =
    typeof idValue === "string" && idValue.trim()
      ? idValue.slice(0, 120)
      : `migrated-${now}-${index}`;
  const blackScore = clamp(
    nonNegativeInteger(value.blackScore ?? value.black),
    0,
    64,
  );
  const whiteScore = clamp(
    nonNegativeInteger(value.whiteScore ?? value.white),
    0,
    64,
  );
  const duration = value.durationMs;

  return {
    id,
    playedAt: safeTimestamp(value.playedAt ?? value.endedAt, now),
    mode: asMode(value.mode) ?? "ai",
    difficulty: asDifficulty(value.difficulty) ?? "advanced",
    playerColor: asPlayerColor(value.playerColor ?? value.color) ?? "black",
    winner,
    blackScore,
    whiteScore,
    moves: clamp(nonNegativeInteger(value.moves ?? value.moveCount), 0, 64),
    ...(isFiniteNumber(duration) && duration >= 0
      ? { durationMs: Math.floor(duration) }
      : {}),
  };
}

function normalizeRecentGames(value: unknown, now: number): RecentGameSummary[] {
  if (!Array.isArray(value)) return [];
  // Keep the newest tail if a legacy build let the list grow without bounds.
  return value
    .map((entry, index) => normalizeRecentGame(entry, index, now))
    .filter((entry) => entry !== null)
    .slice(-MAX_RECENT_GAMES);
}

function getProfilePayload(value: UnknownRecord): UnknownRecord | null {
  if (isRecord(value.profile)) return value.profile;
  if (isRecord(value.data)) return value.data;

  const profileKeys = [
    "settings",
    "stats",
    "statistics",
    "recentGames",
    "history",
    "currentGame",
    "activeGame",
  ];
  return profileKeys.some((key) => key in value) ? value : null;
}

/**
 * Upgrade a recognized legacy/current object into the current canonical shape.
 * Throws for unknown future versions and data that has no recoverable profile.
 */
export function migrateProfile(
  value: unknown,
  now = Date.now(),
): StoredProfileEnvelope {
  if (!isRecord(value)) throw new Error("Profile is not an object");

  const version = value.schemaVersion;
  if (isFiniteNumber(version) && version > PROFILE_SCHEMA_VERSION) {
    throw new Error(`Unsupported future profile version: ${version}`);
  }
  if (
    version !== undefined &&
    (!Number.isInteger(version) || (version as number) < 0)
  ) {
    throw new Error("Invalid profile schema version");
  }

  const payload = getProfilePayload(value);
  if (!payload) throw new Error("Profile has no recoverable fields");

  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    updatedAt: safeTimestamp(value.updatedAt, now),
    profile: {
      settings: normalizeSettings(payload.settings),
      stats: normalizeStats(payload.stats ?? payload.statistics),
      recentGames: normalizeRecentGames(
        payload.recentGames ?? payload.history,
        now,
      ),
      currentGame: normalizeSavedGame(
        payload.currentGame ?? payload.activeGame,
        now,
      ),
    },
  };
}

function isStatLine(value: unknown): value is StoredStatLine {
  return (
    isRecord(value) &&
    Number.isInteger(value.wins) &&
    (value.wins as number) >= 0 &&
    Number.isInteger(value.losses) &&
    (value.losses as number) >= 0 &&
    Number.isInteger(value.draws) &&
    (value.draws as number) >= 0
  );
}

function isCanonicalResult(
  value: unknown,
): value is StoredGameResultSnapshot | null {
  if (value === null) return true;
  if (!isRecord(value) || !asWinner(value.winner)) return false;
  if (
    !Number.isInteger(value.black) ||
    (value.black as number) < 0 ||
    (value.black as number) > 64 ||
    !Number.isInteger(value.white) ||
    (value.white as number) < 0 ||
    (value.white as number) > 64 ||
    value.margin !== Math.abs((value.black as number) - (value.white as number))
  ) {
    return false;
  }
  return (
    value.reason === undefined ||
    value.reason === "board-full" ||
    value.reason === "no-moves" ||
    value.reason === "resign" ||
    value.reason === "timeout"
  );
}

function isCanonicalMove(value: unknown): value is StoredMoveSnapshot {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.index) &&
    (value.index as number) >= 0 &&
    (value.index as number) <= 63 &&
    Number.isInteger(value.row) &&
    (value.row as number) >= 0 &&
    (value.row as number) <= 7 &&
    Number.isInteger(value.col) &&
    (value.col as number) >= 0 &&
    (value.col as number) <= 7 &&
    asPlayer(value.player) !== null &&
    typeof value.notation === "string" &&
    Array.isArray(value.flipped) &&
    value.flipped.every(
      (square) =>
        Number.isInteger(square) &&
        (square as number) >= 0 &&
        (square as number) <= 63,
    )
  );
}

function isCanonicalPosition(value: unknown): value is StoredPositionSnapshot {
  if (!isRecord(value)) return false;
  return (
    typeof value.black === "string" &&
    normalizeBitboard(value.black) === value.black &&
    typeof value.white === "string" &&
    normalizeBitboard(value.white) === value.white &&
    asPlayer(value.turn) !== null &&
    (value.status === "playing" || value.status === "finished") &&
    Number.isInteger(value.consecutivePasses) &&
    (value.consecutivePasses as number) >= 0 &&
    (value.consecutivePasses as number) <= 2 &&
    isCanonicalResult(value.result)
  );
}

function isCanonicalHistoryEntry(value: unknown): value is StoredHistoryEntry {
  if (!isRecord(value) || !isCanonicalPosition(value.before)) return false;
  if (!asPlayer(value.player)) return false;
  if (value.autoPassed !== null && !asPlayer(value.autoPassed)) return false;
  if (value.kind === "pass") return value.move === null;
  return value.kind === "move" && isCanonicalMove(value.move);
}

function isCanonicalSavedGame(value: unknown): value is SavedGameSnapshot {
  if (!isRecord(value) || !isCanonicalPosition(value)) return false;
  const remaining = value.timeRemaining;
  const validRemaining =
    remaining === null ||
    (isRecord(remaining) &&
      Number.isInteger(remaining.black) &&
      (remaining.black as number) >= 0 &&
      Number.isInteger(remaining.white) &&
      (remaining.white as number) >= 0);

  return (
    typeof value.gameId === "string" &&
    value.gameId.length > 0 &&
    Array.isArray(value.history) &&
    value.history.every(isCanonicalHistoryEntry) &&
    (value.mode === "ai" || value.mode === "local") &&
    DIFFICULTIES.includes(value.difficulty as StoredDifficulty) &&
    (value.timerMode === "casual" || value.timerMode === "challenge") &&
    (value.playerColor === "black" ||
      value.playerColor === "white" ||
      value.playerColor === "random") &&
    validRemaining &&
    Number.isInteger(value.startedAt) &&
    (value.startedAt as number) >= 0 &&
    Number.isInteger(value.updatedAt) &&
    (value.updatedAt as number) >= 0
  );
}

function isCanonicalRecentGame(value: unknown): value is RecentGameSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    Number.isInteger(value.playedAt) &&
    (value.playedAt as number) >= 0 &&
    (value.mode === "ai" || value.mode === "local") &&
    DIFFICULTIES.includes(value.difficulty as StoredDifficulty) &&
    (value.playerColor === "black" ||
      value.playerColor === "white" ||
      value.playerColor === "random") &&
    asWinner(value.winner) !== null &&
    Number.isInteger(value.blackScore) &&
    (value.blackScore as number) >= 0 &&
    (value.blackScore as number) <= 64 &&
    Number.isInteger(value.whiteScore) &&
    (value.whiteScore as number) >= 0 &&
    (value.whiteScore as number) <= 64 &&
    Number.isInteger(value.moves) &&
    (value.moves as number) >= 0 &&
    (value.moves as number) <= 64 &&
    (value.durationMs === undefined ||
      (Number.isInteger(value.durationMs) &&
        (value.durationMs as number) >= 0))
  );
}

/** Strict guard for the canonical current schema. */
export function validateProfile(value: unknown): value is StoredProfileEnvelope {
  if (!isRecord(value) || value.schemaVersion !== PROFILE_SCHEMA_VERSION) {
    return false;
  }
  if (!isFiniteNumber(value.updatedAt) || !isRecord(value.profile)) return false;

  const { settings, stats, recentGames, currentGame } = value.profile;
  if (!isRecord(settings) || !isRecord(stats) || !Array.isArray(recentGames)) {
    return false;
  }

  if (
    (settings.mode !== "ai" && settings.mode !== "local") ||
    !DIFFICULTIES.includes(settings.difficulty as StoredDifficulty) ||
    (settings.timerMode !== "casual" && settings.timerMode !== "challenge") ||
    (settings.playerColor !== "black" &&
      settings.playerColor !== "white" &&
      settings.playerColor !== "random") ||
    typeof settings.muted !== "boolean" ||
    !isFiniteNumber(settings.volume) ||
    settings.volume < 0 ||
    settings.volume > 1 ||
    !DIFFICULTIES.every((difficulty) => isStatLine(stats[difficulty])) ||
    recentGames.length > MAX_RECENT_GAMES
  ) {
    return false;
  }

  if (!recentGames.every(isCanonicalRecentGame)) return false;

  if (currentGame !== null && !isCanonicalSavedGame(currentGame)) return false;

  return true;
}

function browserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(options: ProfileStorageOptions): StorageLike | null {
  return options.storage === undefined ? browserStorage() : options.storage;
}

function safeGet(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function backupRecovery(
  storage: StorageLike,
  sourceKey: string,
  raw: string,
  now: number,
): void {
  const backup: RecoveryBackup = { savedAt: now, sourceKey, raw };
  try {
    storage.setItem(PROFILE_RECOVERY_STORAGE_KEY, JSON.stringify(backup));
  } catch {
    // A quota/security failure must never prevent the game from starting.
  }
}

function parseStored(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}

function hasFutureVersion(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = parseStored(raw);
    return (
      isRecord(parsed) &&
      isFiniteNumber(parsed.schemaVersion) &&
      parsed.schemaVersion > PROFILE_SCHEMA_VERSION
    );
  } catch {
    return false;
  }
}

/**
 * Load and, when possible, normalize/migrate persisted data. Unknown future
 * versions are left byte-for-byte untouched and a default in-memory profile is
 * returned so an older build cannot destroy newer data.
 */
export function loadProfile(
  options: ProfileStorageOptions = {},
): StoredProfileEnvelope {
  const now = (options.now ?? Date.now)();
  const storage = resolveStorage(options);
  if (!storage) return createDefaultProfile(now);

  const stableRaw = safeGet(storage, PROFILE_STORAGE_KEY);
  const sourceKey = stableRaw === null
    ? LEGACY_PROFILE_STORAGE_KEY
    : PROFILE_STORAGE_KEY;
  const raw = stableRaw ?? safeGet(storage, LEGACY_PROFILE_STORAGE_KEY);
  if (raw === null) return createDefaultProfile(now);

  let parsed: unknown;
  try {
    parsed = parseStored(raw);
  } catch {
    backupRecovery(storage, sourceKey, raw, now);
    return createDefaultProfile(now);
  }

  if (
    isRecord(parsed) &&
    isFiniteNumber(parsed.schemaVersion) &&
    parsed.schemaVersion > PROFILE_SCHEMA_VERSION
  ) {
    return createDefaultProfile(now);
  }

  try {
    const migrated = migrateProfile(parsed, now);
    // Canonicalize recoverable partial data and copy legacy data to the stable
    // key. The legacy entry remains available as an additional recovery source.
    try {
      storage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(migrated));
    } catch {
      // Read-only/private-mode storage still gets a usable in-memory profile.
    }
    return migrated;
  } catch {
    backupRecovery(storage, sourceKey, raw, now);
    return createDefaultProfile(now);
  }
}

function asEnvelope(
  value: StoredProfileEnvelope | StoredProfile,
  now: number,
): StoredProfileEnvelope {
  if (isRecord(value) && "schemaVersion" in value) {
    return migrateProfile(value, now);
  }
  return migrateProfile({ schemaVersion: 0, updatedAt: now, profile: value }, now);
}

/**
 * Persist a canonical profile. Returns false when storage is unavailable, the
 * payload is invalid, or a future-version entry is being protected.
 */
export function saveProfile(
  value: StoredProfileEnvelope | StoredProfile,
  options: ProfileStorageOptions = {},
): boolean {
  const storage = resolveStorage(options);
  if (!storage) return false;

  const existing = safeGet(storage, PROFILE_STORAGE_KEY);
  if (hasFutureVersion(existing)) return false;

  try {
    const now = (options.now ?? Date.now)();
    const envelope = asEnvelope(value, now);
    envelope.updatedAt = now;
    storage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}
