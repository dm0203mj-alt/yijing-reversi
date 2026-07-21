import type { D1DatabaseLike, D1PreparedStatementLike } from "./db/d1";

export type SettledMatchMode = "ranked" | "casual" | "friend";
export type SettledResult = "black_win" | "white_win" | "draw";

export interface SettleGameInput {
  matchId: string;
  mode: SettledMatchMode;
  blackUserId: string;
  whiteUserId: string;
  result: SettledResult;
  blackScore: number;
  whiteScore: number;
  moveLog: unknown[];
  finalPosition: { blackMask: string; whiteMask: string; turn: "black" | "white" };
  terminationReason: string;
  finishedAt: number;
}

export interface PlayerRatingChange {
  userId: string;
  before: number;
  after: number;
  delta: number;
}

export interface SettlementOutcome {
  matchId: string;
  alreadySettled: boolean;
  ratings: { black: PlayerRatingChange; white: PlayerRatingChange } | null;
}

interface ExistingMatchRow {
  status: "waiting" | "active" | "completed" | "aborted";
  result: SettledResult | "aborted" | null;
}

interface StatsRow {
  rating: number;
  games_played: number;
}

interface RatingEventRow {
  black_rating_before: number;
  black_rating_after: number;
  black_rating_delta: number;
  white_rating_before: number;
  white_rating_after: number;
  white_rating_delta: number;
}

function statement(db: D1DatabaseLike, sql: string, ...values: unknown[]): D1PreparedStatementLike {
  return db.prepare(sql).bind(...values);
}

export function ratingKFactor(rating: number, completedRankedGames: number): number {
  if (rating >= 1800) return 16;
  if (completedRankedGames < 10) return 40;
  return 24;
}

export function calculateEloChange(
  rating: number,
  opponentRating: number,
  completedRankedGames: number,
  score: 0 | 0.5 | 1,
): number {
  const expected = 1 / (1 + 10 ** ((opponentRating - rating) / 400));
  return Math.round(ratingKFactor(rating, completedRankedGames) * (score - expected));
}

function scores(result: SettledResult): { black: 0 | 0.5 | 1; white: 0 | 0.5 | 1 } {
  if (result === "black_win") return { black: 1, white: 0 };
  if (result === "white_win") return { black: 0, white: 1 };
  return { black: 0.5, white: 0.5 };
}

function counters(result: SettledResult, color: "black" | "white") {
  const won = result === `${color}_win`;
  const draw = result === "draw";
  return { win: won ? 1 : 0, loss: !won && !draw ? 1 : 0, draw: draw ? 1 : 0 };
}

async function existingRatingOutcome(
  db: D1DatabaseLike,
  input: SettleGameInput,
): Promise<SettlementOutcome["ratings"]> {
  const event = await statement(
    db,
    `SELECT black_rating_before, black_rating_after, black_rating_delta,
            white_rating_before, white_rating_after, white_rating_delta
       FROM rating_events WHERE match_id = ?`,
    input.matchId,
  ).first<RatingEventRow>();
  if (!event) return null;
  return {
    black: {
      userId: input.blackUserId,
      before: event.black_rating_before,
      after: event.black_rating_after,
      delta: event.black_rating_delta,
    },
    white: {
      userId: input.whiteUserId,
      before: event.white_rating_before,
      after: event.white_rating_after,
      delta: event.white_rating_delta,
    },
  };
}

/**
 * Called by the singleton MatchmakerDO so rating reads and the atomic D1 batch
 * are serialized across simultaneous room finishes.
 */
export async function settleGame(
  db: D1DatabaseLike,
  input: SettleGameInput,
): Promise<SettlementOutcome> {
  const match = await statement(
    db,
    "SELECT status, result FROM matches WHERE id = ? AND black_user_id = ? AND white_user_id = ?",
    input.matchId,
    input.blackUserId,
    input.whiteUserId,
  ).first<ExistingMatchRow>();
  if (!match) throw new Error("Match archive row is missing or the participants do not match");
  if (match.status === "completed") {
    return {
      matchId: input.matchId,
      alreadySettled: true,
      ratings: await existingRatingOutcome(db, input),
    };
  }
  if (match.status === "aborted") throw new Error("An aborted match cannot be settled");

  const winnerUserId =
    input.result === "black_win"
      ? input.blackUserId
      : input.result === "white_win"
        ? input.whiteUserId
        : null;
  const archive = statement(
    db,
    `UPDATE matches
        SET status = 'completed', result = ?, winner_user_id = ?,
            black_score = ?, white_score = ?, move_count = ?,
            move_log_json = ?, final_position = ?, termination_reason = ?,
            started_at = COALESCE(started_at, created_at), finished_at = ?
      WHERE id = ? AND status IN ('waiting', 'active')`,
    input.result,
    winnerUserId,
    input.blackScore,
    input.whiteScore,
    input.moveLog.length,
    JSON.stringify(input.moveLog),
    JSON.stringify(input.finalPosition),
    input.terminationReason,
    input.finishedAt,
    input.matchId,
  );

  if (input.mode === "friend") {
    await db.batch([archive]);
    return { matchId: input.matchId, alreadySettled: false, ratings: null };
  }

  const blackCounter = counters(input.result, "black");
  const whiteCounter = counters(input.result, "white");
  const baseCondition = `EXISTS (
    SELECT 1 FROM matches m WHERE m.id = ? AND m.status IN ('waiting', 'active')
  )`;

  if (input.mode === "casual") {
    await db.batch([
      statsUpdate(
        db,
        input.blackUserId,
        "casual",
        blackCounter,
        input.finishedAt,
        input.matchId,
        baseCondition,
      ),
      statsUpdate(
        db,
        input.whiteUserId,
        "casual",
        whiteCounter,
        input.finishedAt,
        input.matchId,
        baseCondition,
      ),
      archive,
    ]);
    return { matchId: input.matchId, alreadySettled: false, ratings: null };
  }

  const [blackStats, whiteStats] = await Promise.all([
    statement(
      db,
      "SELECT rating, games_played FROM player_mode_stats WHERE user_id = ? AND mode = 'ranked'",
      input.blackUserId,
    ).first<StatsRow>(),
    statement(
      db,
      "SELECT rating, games_played FROM player_mode_stats WHERE user_id = ? AND mode = 'ranked'",
      input.whiteUserId,
    ).first<StatsRow>(),
  ]);
  if (!blackStats || !whiteStats) throw new Error("Ranked statistics are missing");

  const resultScores = scores(input.result);
  const blackDelta = calculateEloChange(
    blackStats.rating,
    whiteStats.rating,
    blackStats.games_played,
    resultScores.black,
  );
  const whiteDelta = calculateEloChange(
    whiteStats.rating,
    blackStats.rating,
    whiteStats.games_played,
    resultScores.white,
  );
  const blackAfter = Math.max(0, Math.min(5000, blackStats.rating + blackDelta));
  const whiteAfter = Math.max(0, Math.min(5000, whiteStats.rating + whiteDelta));
  const eventId = `rating_${input.matchId}`.slice(0, 96);
  const notSettled = `${baseCondition} AND NOT EXISTS (
    SELECT 1 FROM rating_events re WHERE re.match_id = ?
  )`;

  await db.batch([
    rankedStatsUpdate(
      db,
      input.blackUserId,
      blackStats.rating,
      blackAfter,
      blackCounter,
      input.finishedAt,
      input.matchId,
      notSettled,
    ),
    rankedStatsUpdate(
      db,
      input.whiteUserId,
      whiteStats.rating,
      whiteAfter,
      whiteCounter,
      input.finishedAt,
      input.matchId,
      notSettled,
    ),
    statement(
      db,
      `INSERT INTO rating_events
        (id, match_id, black_user_id, white_user_id,
         black_rating_before, black_rating_after, black_rating_delta,
         white_rating_before, white_rating_after, white_rating_delta, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ${baseCondition}
          AND NOT EXISTS (SELECT 1 FROM rating_events WHERE match_id = ?)`,
      eventId,
      input.matchId,
      input.blackUserId,
      input.whiteUserId,
      blackStats.rating,
      blackAfter,
      blackAfter - blackStats.rating,
      whiteStats.rating,
      whiteAfter,
      whiteAfter - whiteStats.rating,
      input.finishedAt,
      input.matchId,
      input.matchId,
    ),
    archive,
  ]);

  return {
    matchId: input.matchId,
    alreadySettled: false,
    ratings: {
      black: {
        userId: input.blackUserId,
        before: blackStats.rating,
        after: blackAfter,
        delta: blackAfter - blackStats.rating,
      },
      white: {
        userId: input.whiteUserId,
        before: whiteStats.rating,
        after: whiteAfter,
        delta: whiteAfter - whiteStats.rating,
      },
    },
  };
}

function statsUpdate(
  db: D1DatabaseLike,
  userId: string,
  mode: "casual",
  counter: { win: number; loss: number; draw: number },
  finishedAt: number,
  matchId: string,
  condition: string,
): D1PreparedStatementLike {
  return statement(
    db,
    `UPDATE player_mode_stats
        SET games_played = games_played + 1,
            wins = wins + ?, losses = losses + ?, draws = draws + ?,
            current_streak = CASE WHEN ? = 1 THEN current_streak + 1 WHEN ? = 1 THEN 0 ELSE current_streak END,
            best_win_streak = CASE WHEN ? = 1 THEN MAX(best_win_streak, current_streak + 1) ELSE best_win_streak END,
            updated_at = ?
      WHERE user_id = ? AND mode = ? AND ${condition}`,
    counter.win,
    counter.loss,
    counter.draw,
    counter.win,
    counter.loss,
    counter.win,
    finishedAt,
    userId,
    mode,
    matchId,
  );
}

function rankedStatsUpdate(
  db: D1DatabaseLike,
  userId: string,
  ratingBefore: number,
  ratingAfter: number,
  counter: { win: number; loss: number; draw: number },
  finishedAt: number,
  matchId: string,
  condition: string,
): D1PreparedStatementLike {
  return statement(
    db,
    `UPDATE player_mode_stats
        SET rating = ?, peak_rating = MAX(peak_rating, ?),
            games_played = games_played + 1,
            wins = wins + ?, losses = losses + ?, draws = draws + ?,
            current_streak = CASE WHEN ? = 1 THEN current_streak + 1 WHEN ? = 1 THEN 0 ELSE current_streak END,
            best_win_streak = CASE WHEN ? = 1 THEN MAX(best_win_streak, current_streak + 1) ELSE best_win_streak END,
            updated_at = ?
      WHERE user_id = ? AND mode = 'ranked' AND rating = ? AND ${condition}`,
    ratingAfter,
    ratingAfter,
    counter.win,
    counter.loss,
    counter.draw,
    counter.win,
    counter.loss,
    counter.win,
    finishedAt,
    userId,
    ratingBefore,
    matchId,
    matchId,
  );
}

