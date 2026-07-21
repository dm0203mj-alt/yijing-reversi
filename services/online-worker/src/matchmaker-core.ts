export type QueueMode = "ranked" | "casual";
export type CooldownLevel = "short" | "medium" | "long";

export const RANKED_INITIAL_RANGE = 100;
export const RANKED_RANGE_STEP = 50;
export const RANKED_RANGE_INTERVAL_MS = 10_000;
export const RANKED_MAX_RANGE = 400;
export const QUEUE_ENTRY_TTL_MS = 10 * 60_000;
export const QUEUE_COOLDOWNS_MS = Object.freeze({
  short: 30_000,
  medium: 2 * 60_000,
  long: 10 * 60_000,
});

export interface QueueEntry {
  userId: string;
  sessionId: string;
  connectionId: string;
  mode: QueueMode;
  elo: number;
  joinedAt: number;
  expiresAt: number;
}

export interface MatchPair {
  first: QueueEntry;
  second: QueueEntry;
}

export interface MatchmakerSnapshot {
  version: 1;
  entries: QueueEntry[];
  activeMatches: Array<{ userId: string; matchId: string }>;
  cooldowns: Array<{ userId: string; until: number }>;
  cooldownStrikes?: Array<{ userId: string; count: number; lastFailureAt: number }>;
}

export interface JoinInput {
  userId: string;
  sessionId: string;
  connectionId: string;
  mode: QueueMode;
  authoritativeElo: number;
  hasActiveMatch: boolean;
  now: number;
}

export interface CoreResult {
  matches: MatchPair[];
  expired: QueueEntry[];
  nextAlarmAt: number | null;
}

export interface JoinResult extends CoreResult {
  queued: QueueEntry | null;
}

export type PairPolicy = (first: QueueEntry, second: QueueEntry) => boolean | Promise<boolean>;

export type MatchmakerErrorCode =
  | "already_queued"
  | "active_match"
  | "queue_cooldown"
  | "invalid_queue_entry";

export class MatchmakerError extends Error {
  constructor(
    readonly code: MatchmakerErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MatchmakerError";
  }
}

export class MatchmakerCore {
  private entries: QueueEntry[] = [];
  private readonly activeMatches = new Map<string, string>();
  private readonly cooldowns = new Map<string, number>();
  private readonly cooldownStrikes = new Map<string, { count: number; lastFailureAt: number }>();

  constructor(snapshot?: MatchmakerSnapshot) {
    if (snapshot?.version === 1) {
      this.entries = snapshot.entries.map((entry) => ({ ...entry }));
      for (const active of snapshot.activeMatches) {
        this.activeMatches.set(active.userId, active.matchId);
      }
      for (const cooldown of snapshot.cooldowns) {
        this.cooldowns.set(cooldown.userId, cooldown.until);
      }
      for (const strike of snapshot.cooldownStrikes ?? []) {
        this.cooldownStrikes.set(strike.userId, {
          count: Math.max(0, Math.min(3, strike.count)),
          lastFailureAt: strike.lastFailureAt,
        });
      }
    }
  }

  async join(input: JoinInput, canPair: PairPolicy): Promise<JoinResult> {
    validateJoin(input);
    const expired = this.prune(input.now);
    const cooldownUntil = this.cooldowns.get(input.userId) ?? 0;
    if (cooldownUntil > input.now) {
      throw new MatchmakerError("queue_cooldown", "Queue cooldown is active.", {
        retryAt: cooldownUntil,
        retryAfterMs: cooldownUntil - input.now,
      });
    }
    if (input.hasActiveMatch || this.activeMatches.has(input.userId)) {
      throw new MatchmakerError("active_match", "Player already has an active match.");
    }
    if (this.entries.some((entry) => entry.userId === input.userId)) {
      throw new MatchmakerError(
        "already_queued",
        "Player is already queued from this or another tab.",
      );
    }

    const entry: QueueEntry = {
      userId: input.userId,
      sessionId: input.sessionId,
      connectionId: input.connectionId,
      mode: input.mode,
      elo: input.authoritativeElo,
      joinedAt: input.now,
      expiresAt: input.now + QUEUE_ENTRY_TTL_MS,
    };
    this.entries.push(entry);
    const matches = await this.scanMode(input.mode, input.now, canPair);
    return {
      queued: this.entries.some((candidate) => candidate.userId === input.userId) ? entry : null,
      matches,
      expired,
      nextAlarmAt: this.nextAlarmAt(input.now),
    };
  }

  async alarm(now: number, canPair: PairPolicy): Promise<CoreResult> {
    const expired = this.prune(now);
    const matches = [
      ...(await this.scanMode("ranked", now, canPair)),
      ...(await this.scanMode("casual", now, canPair)),
    ];
    return { matches, expired, nextAlarmAt: this.nextAlarmAt(now) };
  }

  leave(userId: string, connectionId?: string, now = Date.now()): CoreResult {
    const expired = this.prune(now);
    this.entries = this.entries.filter(
      (entry) =>
        entry.userId !== userId ||
        (connectionId !== undefined && entry.connectionId !== connectionId),
    );
    return { matches: [], expired, nextAlarmAt: this.nextAlarmAt(now) };
  }

  applyCooldown(userId: string, level: CooldownLevel, now: number) {
    const until = now + QUEUE_COOLDOWNS_MS[level];
    this.entries = this.entries.filter((entry) => entry.userId !== userId);
    this.cooldowns.set(userId, until);
    return { level, until, retryAfterMs: QUEUE_COOLDOWNS_MS[level] } as const;
  }

  applyProgressiveCooldown(userId: string, now: number) {
    const previous = this.cooldownStrikes.get(userId);
    const count = Math.min(3, (previous?.count ?? 0) + 1);
    this.cooldownStrikes.set(userId, { count, lastFailureAt: now });
    const level: CooldownLevel = count === 1 ? "short" : count === 2 ? "medium" : "long";
    return this.applyCooldown(userId, level, now);
  }

  clearCooldownFailures(userId: string): void {
    this.cooldownStrikes.delete(userId);
    this.cooldowns.delete(userId);
  }

  cooldownUntil(userId: string, now: number): number | null {
    const until = this.cooldowns.get(userId) ?? 0;
    if (until <= now) {
      this.cooldowns.delete(userId);
      return null;
    }
    return until;
  }

  searchRange(userId: string, now: number): number | null {
    const entry = this.entries.find((candidate) => candidate.userId === userId);
    if (!entry) return null;
    return entry.mode === "ranked" ? rankedRange(entry, now) : 0;
  }

  queuedEntry(userId: string): QueueEntry | null {
    return this.entries.find((entry) => entry.userId === userId) ?? null;
  }

  markMatch(userIds: readonly [string, string], matchId: string): void {
    this.activeMatches.set(userIds[0], matchId);
    this.activeMatches.set(userIds[1], matchId);
    this.entries = this.entries.filter(
      (entry) => entry.userId !== userIds[0] && entry.userId !== userIds[1],
    );
  }

  releaseMatch(matchId: string): void {
    for (const [userId, activeMatchId] of this.activeMatches) {
      if (activeMatchId === matchId) this.activeMatches.delete(userId);
    }
  }

  restorePair(pair: MatchPair, matchId: string, now: number): void {
    this.releaseMatch(matchId);
    for (const entry of [pair.first, pair.second]) {
      if (entry.expiresAt > now && !this.entries.some((item) => item.userId === entry.userId)) {
        this.entries.push(entry);
      }
    }
    this.sortQueue();
  }

  nextAlarmAt(now: number): number | null {
    let nearest: number | null = null;
    for (const entry of this.entries) {
      nearest = minimumFuture(nearest, entry.expiresAt, now);
      if (entry.mode === "ranked") {
        const currentRange = rankedRange(entry, now);
        if (currentRange < RANKED_MAX_RANGE) {
          const completedSteps = Math.floor((now - entry.joinedAt) / RANKED_RANGE_INTERVAL_MS);
          const nextExpansion = entry.joinedAt + (completedSteps + 1) * RANKED_RANGE_INTERVAL_MS;
          nearest = minimumFuture(nearest, nextExpansion, now);
        }
      }
    }
    return nearest;
  }

  snapshot(now = Date.now()): MatchmakerSnapshot {
    this.prune(now);
    for (const [userId, until] of this.cooldowns) {
      if (until <= now) this.cooldowns.delete(userId);
    }
    return {
      version: 1,
      entries: this.entries.map((entry) => ({ ...entry })),
      activeMatches: [...this.activeMatches].map(([userId, matchId]) => ({ userId, matchId })),
      cooldowns: [...this.cooldowns].map(([userId, until]) => ({ userId, until })),
      cooldownStrikes: [...this.cooldownStrikes].map(([userId, value]) => ({
        userId,
        count: value.count,
        lastFailureAt: value.lastFailureAt,
      })),
    };
  }

  private async scanMode(mode: QueueMode, now: number, canPair: PairPolicy): Promise<MatchPair[]> {
    const matches: MatchPair[] = [];
    while (true) {
      const candidates = this.entries
        .filter((entry) => entry.mode === mode)
        .sort(compareEntries);
      let found: MatchPair | null = null;

      for (let firstIndex = 0; firstIndex < candidates.length - 1 && !found; firstIndex += 1) {
        const first = candidates[firstIndex];
        if (!first) continue;
        for (let secondIndex = firstIndex + 1; secondIndex < candidates.length; secondIndex += 1) {
          const second = candidates[secondIndex];
          if (!second || first.userId === second.userId) continue;
          if (mode === "ranked") {
            const difference = Math.abs(first.elo - second.elo);
            if (difference > rankedRange(first, now) || difference > rankedRange(second, now)) {
              continue;
            }
          }
          if (await canPair(first, second)) {
            found = { first, second };
            break;
          }
        }
      }

      if (!found) break;
      this.entries = this.entries.filter(
        (entry) => entry !== found?.first && entry !== found?.second,
      );
      matches.push(found);
    }
    return matches;
  }

  private prune(now: number): QueueEntry[] {
    const expired = this.entries.filter((entry) => entry.expiresAt <= now);
    if (expired.length > 0) {
      const expiredUsers = new Set(expired.map((entry) => entry.userId));
      this.entries = this.entries.filter((entry) => !expiredUsers.has(entry.userId));
    }
    return expired;
  }

  private sortQueue(): void {
    this.entries.sort(compareEntries);
  }
}

export function rankedRange(entry: Pick<QueueEntry, "joinedAt">, now: number): number {
  const elapsed = Math.max(0, now - entry.joinedAt);
  const steps = Math.floor(elapsed / RANKED_RANGE_INTERVAL_MS);
  return Math.min(RANKED_MAX_RANGE, RANKED_INITIAL_RANGE + steps * RANKED_RANGE_STEP);
}

function validateJoin(input: JoinInput): void {
  if (
    !input.userId ||
    !input.sessionId ||
    !input.connectionId ||
    (input.mode !== "ranked" && input.mode !== "casual") ||
    !Number.isInteger(input.authoritativeElo) ||
    input.authoritativeElo < 0 ||
    input.authoritativeElo > 5000 ||
    !Number.isFinite(input.now)
  ) {
    throw new MatchmakerError("invalid_queue_entry", "Queue entry is invalid.");
  }
}

function compareEntries(first: QueueEntry, second: QueueEntry): number {
  return first.joinedAt - second.joinedAt || first.userId.localeCompare(second.userId);
}

function minimumFuture(current: number | null, candidate: number, now: number): number {
  const future = candidate <= now ? now + 1 : candidate;
  return current === null ? future : Math.min(current, future);
}
