/// <reference lib="webworker" />

import { findBestMove, SearchCancelledError } from "./ai";
import { deserializePosition } from "./engine";
import type { Difficulty, WorkerRequest, WorkerResponse } from "./types";

const scope: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;
const cancelledRequests = new Set<string>();
const cancelledGames = new Set<string>();
const queued = new Map<string, ReturnType<typeof setTimeout>>();

function requestKey(gameId: string, requestId: string): string {
  return `${gameId}:${requestId}`;
}

function defaultBudget(difficulty: Difficulty): number {
  if (difficulty === "easy") return 120;
  if (difficulty === "master") return 1_850;
  return 550;
}

function safeBudget(request: Extract<WorkerRequest, { type: "search" }>): number {
  const requested = request.timeBudgetMs ?? (request.purpose === "hint" ? 450 : defaultBudget(request.difficulty));
  const maximum = request.purpose === "hint" ? 750 : request.difficulty === "master" ? 2_000 : 900;
  return Math.max(20, Math.min(maximum, requested));
}

function post(message: WorkerResponse): void {
  scope.postMessage(message);
}

function markCancelled(gameId: string, requestId: string): void {
  post({ type: "cancelled", gameId, requestId });
}

function runSearch(request: Extract<WorkerRequest, { type: "search" }>): void {
  const key = requestKey(request.gameId, request.requestId);
  queued.delete(key);
  if (cancelledGames.has(request.gameId) || cancelledRequests.has(key)) {
    markCancelled(request.gameId, request.requestId);
    return;
  }

  try {
    const position = deserializePosition(request.position);
    const result = findBestMove(position, request.difficulty, {
      timeBudgetMs: safeBudget(request),
      shouldCancel: () => cancelledGames.has(request.gameId) || cancelledRequests.has(key),
    });
    if (cancelledGames.has(request.gameId) || cancelledRequests.has(key)) {
      markCancelled(request.gameId, request.requestId);
      return;
    }
    post({ type: "result", gameId: request.gameId, requestId: request.requestId, result });
  } catch (error) {
    if (error instanceof SearchCancelledError) {
      markCancelled(request.gameId, request.requestId);
      return;
    }
    post({
      type: "error",
      gameId: request.gameId,
      requestId: request.requestId,
      message: error instanceof Error ? error.message : "Unknown AI worker failure",
    });
  } finally {
    cancelledRequests.delete(key);
  }
}

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.type === "cancel") {
    if (request.requestId) {
      const key = requestKey(request.gameId, request.requestId);
      cancelledRequests.add(key);
      const pending = queued.get(key);
      if (pending !== undefined) {
        clearTimeout(pending);
        queued.delete(key);
        markCancelled(request.gameId, request.requestId);
      }
    } else {
      cancelledGames.add(request.gameId);
      for (const [key, pending] of queued) {
        if (!key.startsWith(`${request.gameId}:`)) continue;
        clearTimeout(pending);
        queued.delete(key);
        markCancelled(request.gameId, key.slice(request.gameId.length + 1));
      }
    }
    return;
  }

  const key = requestKey(request.gameId, request.requestId);
  // A new search with a new gameId is allowed even if an older game was cancelled.
  cancelledRequests.delete(key);
  cancelledGames.delete(request.gameId);
  const pending = setTimeout(() => runSearch(request), 0);
  queued.set(key, pending);
};

export {};
