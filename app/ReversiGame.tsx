"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  applyMove,
  createInitialGameState,
  deserializeGameState,
  getDiscAt,
  getFlips,
  getLegalMoves,
  getScore,
  indexToNotation,
  serializeGameState,
  serializePosition,
  undoLastMove,
  undoToDecisionPoint,
} from "../lib/reversi/engine";
import {
  configureAudio,
  installAudioLifecycle,
  playSound,
} from "../lib/reversi/audio";
import { findBestMove } from "../lib/reversi/ai";
import {
  createDefaultProfile,
  loadProfile,
  saveProfile,
  type RecentGameSummary,
  type StoredPlayerColor,
  type StoredProfileEnvelope,
  type StoredSettings,
} from "../lib/reversi/storage";
import type {
  AIResult,
  Difficulty,
  GameMode,
  GameState,
  Player,
  SerializedGameState,
  TimerMode,
  WorkerRequest,
  WorkerResponse,
} from "../lib/reversi/types";

const DIFFICULTY_LABELS: Record<Difficulty, string> = {
  easy: "入门",
  advanced: "高手",
  master: "大师",
};

const PLAYER_LABELS: Record<Player, string> = {
  black: "黑方",
  white: "白方",
};

const AI_BUDGETS: Record<Difficulty, number> = {
  easy: 150,
  advanced: 650,
  master: 1900,
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

type PendingSearch = {
  gameId: string;
  requestId: string;
  purpose: "move" | "hint";
  positionKey: string;
};

type SettingsPatch = Partial<
  Pick<StoredSettings, "mode" | "difficulty" | "timerMode" | "playerColor">
>;

function randomPlayer(): Player {
  return Math.random() < 0.5 ? "black" : "white";
}

function humanColorFromSetting(value: StoredPlayerColor): Player {
  return value === "random" ? randomPlayer() : value;
}

function cloneProfile(
  current: StoredProfileEnvelope,
  settings: StoredSettings,
): StoredProfileEnvelope {
  return {
    ...current,
    updatedAt: Date.now(),
    profile: {
      ...current.profile,
      settings,
    },
  };
}

function resultTitle(game: GameState, mode: GameMode, humanColor: Player): string {
  if (!game.result || game.result.winner === "draw") return "和局 · 棋逢对手";
  if (mode === "local") return `${PLAYER_LABELS[game.result.winner]}胜出`;
  return game.result.winner === humanColor ? "胜局 · 落子有声" : "惜败 · 再弈一局";
}

function positionAtReplayStep(game: GameState, step: number): Pick<GameState, "black" | "white" | "turn"> {
  if (step >= game.history.length) return game;
  const entry = game.history[Math.max(0, step)];
  return entry?.before ?? game;
}

function compatibilitySearch(game: GameState): AIResult | null {
  try {
    return findBestMove(game, "easy", { random: () => 0.18 });
  } catch {
    return null;
  }
}

function gamePositionKey(game: Pick<GameState, "black" | "white" | "turn">): string {
  return `${game.black.toString(16)}:${game.white.toString(16)}:${game.turn}`;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((element) => !element.closest('[aria-hidden="true"]'));
}

export function ReversiGame() {
  const [profile, setProfile] = useState<StoredProfileEnvelope>(() =>
    createDefaultProfile(),
  );
  const [game, setGame] = useState<GameState>(() => createInitialGameState());
  const [humanColor, setHumanColor] = useState<Player>("black");
  const [timeRemaining, setTimeRemaining] = useState<Record<Player, number>>({
    black: 30,
    white: 30,
  });
  const [hydrated, setHydrated] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [hint, setHint] = useState<AIResult | null>(null);
  const [lastMove, setLastMove] = useState<number | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showResult, setShowResult] = useState(false);
  const [replayStep, setReplayStep] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [focusedCell, setFocusedCell] = useState(19);

  const profileRef = useRef(profile);
  const gameRef = useRef(game);
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<PendingSearch | null>(null);
  const commitMoveRef = useRef<(index: number, source: "human" | "ai" | "timeout") => void>(
    () => undefined,
  );
  const completedGamesRef = useRef(new Set<string>());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutPendingRef = useRef(false);
  const cellRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const settingsDialogRef = useRef<HTMLElement | null>(null);
  const resultDialogRef = useRef<HTMLElement | null>(null);

  const settings = profile.profile.settings;
  const mode = settings.mode;
  const difficulty = settings.difficulty;
  const timerMode = settings.timerMode;

  const updateProfile = useCallback((next: StoredProfileEnvelope) => {
    profileRef.current = next;
    setProfile(next);
  }, []);

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = setTimeout(() => setToast(null), 2600);
  }, []);

  const destroyWorker = useCallback(() => {
    const pending = pendingRef.current;
    if (workerRef.current && pending) {
      const cancel: WorkerRequest = {
        type: "cancel",
        gameId: pending.gameId,
        requestId: pending.requestId,
      };
      workerRef.current.postMessage(cancel);
    }
    workerRef.current?.terminate();
    workerRef.current = null;
    pendingRef.current = null;
    setIsThinking(false);
    setIsSearching(false);
  }, []);

  const ensureWorker = useCallback((): Worker | null => {
    if (typeof Worker === "undefined") return null;
    if (workerRef.current) return workerRef.current;
    let worker: Worker;
    try {
      worker = new Worker(
        new URL("../lib/reversi/ai.worker.ts", import.meta.url),
        { type: "module" },
      );
    } catch {
      return null;
    }
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const message = event.data;
      const pending = pendingRef.current;
      if (
        !pending ||
        message.gameId !== pending.gameId ||
        message.requestId !== pending.requestId
      ) {
        return;
      }
      if (
        message.gameId !== gameRef.current.gameId ||
        gamePositionKey(gameRef.current) !== pending.positionKey
      ) {
        pendingRef.current = null;
        setIsThinking(false);
        setIsSearching(false);
        return;
      }
      if (message.type === "cancelled") {
        pendingRef.current = null;
        setIsThinking(false);
        setIsSearching(false);
        return;
      }
      if (message.type === "error") {
        pendingRef.current = null;
        setIsThinking(false);
        setIsSearching(false);
        showToast("智能引擎暂时走神，已为你恢复对局");
        if (
          pending.purpose === "move" &&
          gamePositionKey(gameRef.current) === pending.positionKey
        ) {
          const fallback = compatibilitySearch(gameRef.current);
          if (fallback?.move !== null && fallback?.move !== undefined) {
            commitMoveRef.current(fallback.move, "ai");
          }
        }
        return;
      }
      pendingRef.current = null;
      setIsThinking(false);
      setIsSearching(false);
      if (pending.purpose === "hint") {
        setHint(message.result);
        if (message.result.move !== null) {
          showToast(`${message.result.reason} · ${indexToNotation(message.result.move)}`);
        }
        return;
      }
      if (message.result.move !== null) {
        commitMoveRef.current(message.result.move, "ai");
      }
    };
    worker.onerror = () => {
      const pending = pendingRef.current;
      pendingRef.current = null;
      setIsThinking(false);
      setIsSearching(false);
      showToast("智能引擎正在重新连接");
      worker.terminate();
      workerRef.current = null;
      if (
        pending?.purpose === "move" &&
        gamePositionKey(gameRef.current) === pending.positionKey
      ) {
        const fallback = compatibilitySearch(gameRef.current);
        if (fallback?.move !== null && fallback?.move !== undefined) {
          commitMoveRef.current(fallback.move, "ai");
        }
      }
    };
    workerRef.current = worker;
    return worker;
  }, [showToast]);

  const requestSearch = useCallback(
    (purpose: "move" | "hint") => {
      const current = gameRef.current;
      if (current.status !== "playing" || pendingRef.current) return;
      const requestId = `${purpose}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const worker = ensureWorker();
      if (!worker) {
        const pending: PendingSearch = {
          gameId: current.gameId,
          requestId,
          purpose,
          positionKey: gamePositionKey(current),
        };
        pendingRef.current = pending;
        setIsThinking(purpose === "move");
        setIsSearching(true);
        if (purpose === "hint") setHint(null);
        const result = compatibilitySearch(current);
        setTimeout(() => {
          const latest = pendingRef.current;
          if (
            !latest ||
            latest.gameId !== pending.gameId ||
            latest.requestId !== pending.requestId ||
            gameRef.current.gameId !== pending.gameId ||
            gamePositionKey(gameRef.current) !== pending.positionKey
          ) {
            return;
          }
          pendingRef.current = null;
          setIsThinking(false);
          setIsSearching(false);
          if (!result) {
            showToast("当前环境无法启动智能引擎");
            return;
          }
          showToast("已切换至兼容智能模式");
          if (purpose === "hint") {
            setHint(result);
          } else if (result.move !== null) {
            commitMoveRef.current(result.move, "ai");
          }
        }, 140);
        return;
      }
      pendingRef.current = {
        gameId: current.gameId,
        requestId,
        purpose,
        positionKey: gamePositionKey(current),
      };
      setIsThinking(purpose === "move");
      setIsSearching(true);
      if (purpose === "hint") setHint(null);
      const request: WorkerRequest = {
        type: "search",
        gameId: current.gameId,
        requestId,
        position: serializePosition(current),
        difficulty: purpose === "hint" ? "advanced" : difficulty,
        purpose,
        timeBudgetMs: purpose === "hint" ? 500 : AI_BUDGETS[difficulty],
      };
      worker.postMessage(request);
    },
    [difficulty, ensureWorker, showToast],
  );

  const recordCompletedGame = useCallback(
    (finished: GameState) => {
      if (!finished.result || completedGamesRef.current.has(finished.gameId)) return;
      completedGamesRef.current.add(finished.gameId);
      const current = profileRef.current;
      const summary: RecentGameSummary = {
        id: finished.gameId,
        playedAt: Date.now(),
        mode,
        difficulty,
        playerColor: mode === "ai" ? humanColor : "random",
        winner: finished.result.winner,
        blackScore: finished.result.black,
        whiteScore: finished.result.white,
        moves: finished.history.filter((entry) => entry.move !== null).length,
        durationMs: Date.now() - startedAt,
      };
      const stats = {
        easy: { ...current.profile.stats.easy },
        advanced: { ...current.profile.stats.advanced },
        master: { ...current.profile.stats.master },
      };
      if (mode === "ai") {
        const line = stats[difficulty];
        if (finished.result.winner === "draw") line.draws += 1;
        else if (finished.result.winner === humanColor) line.wins += 1;
        else line.losses += 1;
      }
      const next: StoredProfileEnvelope = {
        ...current,
        updatedAt: Date.now(),
        profile: {
          ...current.profile,
          stats,
          recentGames: [summary, ...current.profile.recentGames].slice(0, 20),
          currentGame: null,
        },
      };
      updateProfile(next);
    },
    [difficulty, humanColor, mode, startedAt, updateProfile],
  );

  const commitMove = useCallback(
    (index: number, source: "human" | "ai" | "timeout") => {
      const current = gameRef.current;
      if (current.status !== "playing" || replayStep !== null) return;
      const legal = getLegalMoves(current);
      if (!legal.includes(index)) {
        if (source === "human") showToast("这里不能落子，请选择金色提示位");
        return;
      }
      const flips = getFlips(current, index);
      // A move invalidates any hint calculated from the previous position.
      if (pendingRef.current) destroyWorker();
      let next: GameState;
      try {
        next = applyMove(current, index);
      } catch {
        return;
      }
      gameRef.current = next;
      setGame(next);
      setLastMove(index);
      setHint(null);
      setTimeRemaining({ black: 30, white: 30 });
      timeoutPendingRef.current = false;
      playSound("place");
      if (flips.length > 0) setTimeout(() => playSound("flip"), 110);
      if (source === "timeout") showToast(`已超时，系统代下 ${indexToNotation(index)}`);
      const latest = next.history[next.history.length - 1];
      if (latest?.autoPassed) {
        showToast(`${PLAYER_LABELS[latest.autoPassed]}无合法落点，已自动跳过`);
      }
      if (next.status === "finished") {
        recordCompletedGame(next);
        setShowResult(true);
        setTimeout(() => {
          const winner = next.result?.winner;
          const humanWon = winner !== "draw" && (mode === "local" || winner === humanColor);
          playSound(humanWon ? "win" : "lose");
        }, 260);
      }
    },
    [destroyWorker, humanColor, mode, recordCompletedGame, replayStep, showToast],
  );

  useEffect(() => {
    commitMoveRef.current = commitMove;
  }, [commitMove]);

  const startNewGame = useCallback(
    (patch: SettingsPatch = {}) => {
      destroyWorker();
      const current = profileRef.current;
      const nextSettings: StoredSettings = {
        ...current.profile.settings,
        ...patch,
      };
      const nextProfile = cloneProfile(current, nextSettings);
      nextProfile.profile.currentGame = null;
      updateProfile(nextProfile);
      configureAudio({ muted: nextSettings.muted, volume: nextSettings.volume });
      const nextHuman = humanColorFromSetting(nextSettings.playerColor);
      const nextGame = createInitialGameState();
      gameRef.current = nextGame;
      setGame(nextGame);
      setHumanColor(nextHuman);
      setTimeRemaining({ black: 30, white: 30 });
      setHint(null);
      setLastMove(null);
      setReplayStep(null);
      setShowResult(false);
      setStartedAt(Date.now());
      setFocusedCell(19);
      timeoutPendingRef.current = false;
      showToast(nextSettings.mode === "ai" ? `新局开始 · 你执${PLAYER_LABELS[nextHuman]}` : "本地双人对局开始");
    },
    [destroyWorker, showToast, updateProfile],
  );

  const undo = useCallback(() => {
    if (gameRef.current.status !== "playing" || gameRef.current.history.length === 0) return;
    destroyWorker();
    const current = gameRef.current;
    const next = mode === "ai" ? undoToDecisionPoint(current, humanColor) : undoLastMove(current);
    gameRef.current = next;
    setGame(next);
    setHint(null);
    setReplayStep(null);
    setShowResult(false);
    setLastMove(next.history.at(-1)?.move?.index ?? null);
    setTimeRemaining({ black: 30, white: 30 });
    completedGamesRef.current.delete(current.gameId);
    showToast("已回到上一个决策点");
  }, [destroyWorker, humanColor, mode, showToast]);

  const toggleSound = useCallback(() => {
    const current = profileRef.current;
    const muted = !current.profile.settings.muted;
    const next = cloneProfile(current, { ...current.profile.settings, muted });
    updateProfile(next);
    configureAudio({ muted });
    saveProfile(next);
    showToast(muted ? "音效已关闭" : "音效已开启");
  }, [showToast, updateProfile]);

  const openSettings = useCallback(() => {
    destroyWorker();
    setShowSettings(true);
  }, [destroyWorker]);

  useEffect(() => {
    if (!showSettings) return;
    const dialog = settingsDialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => focusableElements(dialog)[0]?.focus());
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setShowSettings(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements(dialog);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      previous?.focus();
    };
  }, [showSettings]);

  useEffect(() => {
    if (!showResult) return;
    const dialog = resultDialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => focusableElements(dialog)[0]?.focus());
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setReplayStep(game.history.length);
        setShowResult(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements(dialog);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      previous?.focus();
    };
  }, [game.history.length, showResult]);

  /* eslint-disable react-hooks/set-state-in-effect -- hydrate persisted browser state after SSR */
  useEffect(() => {
    const cleanupAudio = installAudioLifecycle();
    const loaded = loadProfile();
    profileRef.current = loaded;
    setProfile(loaded);
    configureAudio({
      muted: loaded.profile.settings.muted,
      volume: loaded.profile.settings.volume,
    });
    const saved = loaded.profile.currentGame;
    if (saved?.status === "playing") {
      try {
        const restored = deserializeGameState(saved as SerializedGameState);
        gameRef.current = restored;
        setGame(restored);
        setHumanColor(saved.playerColor === "random" ? "black" : saved.playerColor);
        setTimeRemaining(saved.timeRemaining ?? { black: 30, white: 30 });
        setStartedAt(saved.startedAt);
        setLastMove(restored.history.at(-1)?.move?.index ?? null);
      } catch {
        showToast("旧棋局无法恢复，已为你开启新局");
      }
    } else {
      setHumanColor(humanColorFromSetting(loaded.profile.settings.playerColor));
    }
    setHydrated(true);
    return () => {
      cleanupAudio();
      workerRef.current?.terminate();
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [showToast]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    gameRef.current = game;
  }, [game]);

  useEffect(() => {
    if (!hydrated) return;
    const current = profileRef.current;
    const serialized = serializeGameState(game);
    const currentGame =
      game.status === "playing"
        ? {
            ...serialized,
            mode,
            difficulty,
            timerMode,
            playerColor: humanColor,
            timeRemaining,
            startedAt,
            updatedAt: Date.now(),
          }
        : null;
    const next: StoredProfileEnvelope = {
      ...current,
      updatedAt: Date.now(),
      profile: { ...current.profile, currentGame },
    };
    profileRef.current = next;
    saveProfile(next);
  }, [difficulty, game, humanColor, hydrated, mode, startedAt, timeRemaining, timerMode]);

  useEffect(() => {
    if (
      !hydrated ||
      mode !== "ai" ||
      game.status !== "playing" ||
      game.turn === humanColor ||
      replayStep !== null ||
      showSettings ||
      pendingRef.current
    ) {
      return;
    }
    const timer = setTimeout(() => requestSearch("move"), 360);
    return () => clearTimeout(timer);
  }, [game, hydrated, humanColor, mode, replayStep, requestSearch, showSettings]);

  useEffect(() => {
    if (
      timerMode !== "challenge" ||
      game.status !== "playing" ||
      replayStep !== null ||
      showSettings ||
      isThinking ||
      (mode === "ai" && game.turn !== humanColor)
    ) {
      return;
    }
    const activePlayer = game.turn;
    let interval: ReturnType<typeof setInterval> | null = null;
    const afterFlip = setTimeout(() => {
      interval = setInterval(() => {
        setTimeRemaining((current) => {
          const nextValue = Math.max(0, current[activePlayer] - 1);
          if (nextValue === 0 && !timeoutPendingRef.current) {
            timeoutPendingRef.current = true;
            setTimeout(() => {
              const latest = gameRef.current;
              const legal = getLegalMoves(latest);
              if (latest.turn === activePlayer && legal.length > 0) {
                const choice = legal[Math.floor(Math.random() * legal.length)];
                commitMoveRef.current(choice, "timeout");
              }
            }, 0);
          }
          return { ...current, [activePlayer]: nextValue };
        });
      }, 1000);
    }, 320);
    return () => {
      clearTimeout(afterFlip);
      if (interval) clearInterval(interval);
    };
  }, [game.status, game.turn, humanColor, isThinking, mode, replayStep, showSettings, timerMode]);

  const displayPosition = useMemo(
    () => (replayStep === null ? game : positionAtReplayStep(game, replayStep)),
    [game, replayStep],
  );
  const score = useMemo(() => getScore(displayPosition), [displayPosition]);
  const legalMoves = useMemo(
    () => (game.status === "playing" ? getLegalMoves(game) : []),
    [game],
  );
  const moveHistory = useMemo(
    () => game.history.flatMap((entry) => (entry.move ? [entry.move] : [])),
    [game.history],
  );
  const humanTurn = mode === "local" || game.turn === humanColor;
  const canPlay = game.status === "playing" && humanTurn && !isSearching && replayStep === null && !showSettings;
  const activeTimer = timeRemaining[game.turn];
  const currentStats = profile.profile.stats[difficulty];
  const blackShare = score.black + score.white === 0 ? 50 : (score.black / (score.black + score.white)) * 100;

  const playerName = useCallback(
    (player: Player) => {
      if (mode === "local") return player === "black" ? "黑方棋手" : "白方棋手";
      return player === humanColor ? "你" : `弈境 AI · ${DIFFICULTY_LABELS[difficulty]}`;
    },
    [difficulty, humanColor, mode],
  );

  const statusText = useMemo(() => {
    if (replayStep !== null) return `复盘中 · 第 ${replayStep} / ${game.history.length} 手`;
    if (game.status === "finished") return resultTitle(game, mode, humanColor);
    if (isThinking) return "弈境智能思考中…";
    if (mode === "ai") return game.turn === humanColor ? "当前是你的回合" : "弈境智能准备落子";
    return `轮到${PLAYER_LABELS[game.turn]}落子`;
  }, [game, humanColor, isThinking, mode, replayStep]);

  const handleCell = useCallback(
    (index: number) => {
      setFocusedCell(index);
      if (canPlay) commitMove(index, "human");
    },
    [canPlay, commitMove],
  );

  const handleBoardKey = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      const row = Math.floor(index / 8);
      const col = index % 8;
      let target = index;
      if (event.key === "ArrowUp") target = Math.max(0, row - 1) * 8 + col;
      else if (event.key === "ArrowDown") target = Math.min(7, row + 1) * 8 + col;
      else if (event.key === "ArrowLeft") target = row * 8 + Math.max(0, col - 1);
      else if (event.key === "ArrowRight") target = row * 8 + Math.min(7, col + 1);
      else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        handleCell(index);
        return;
      } else return;
      event.preventDefault();
      setFocusedCell(target);
      cellRefs.current[target]?.focus();
    },
    [handleCell],
  );

  const requestHint = useCallback(() => {
    if (!canPlay || pendingRef.current) return;
    requestSearch("hint");
    showToast("正在推演关键变化…");
  }, [canPlay, requestSearch, showToast]);

  const renderPlayerCard = (player: Player, compact = false) => {
    const isAi = mode === "ai" && player !== humanColor;
    const active = game.status === "playing" && game.turn === player;
    return (
      <div className={`player-card${active ? " active" : ""}`} data-player={player}>
        <div className={`avatar-medallion${isAi ? " ai" : ""}${active && isAi && isThinking ? " thinking" : ""}`} aria-hidden="true">
          {isAi ? "智" : player === "black" ? "玄" : "素"}
        </div>
        <div className="player-meta">
          <strong>{playerName(player)}</strong>
          {!compact && <span>{player === "black" ? "执黑 · 先行" : "执白 · 后手"}</span>}
        </div>
        <span className="score-number" aria-label={`${PLAYER_LABELS[player]} ${score[player]} 子`}>
          {score[player]}
        </span>
      </div>
    );
  };

  const settingsControls = (
    <div className="config-grid">
      <label className="config-label">
        对局模式
        <select
          className="select-control"
          aria-label="对局模式"
          value={mode}
          onChange={(event) => startNewGame({ mode: event.target.value as GameMode })}
        >
          <option value="ai">人机对弈</option>
          <option value="local">本地双人</option>
        </select>
      </label>
      <label className="config-label">
        智能强度
        <select
          className="select-control"
          aria-label="智能强度"
          value={difficulty}
          disabled={mode === "local"}
          onChange={(event) => startNewGame({ difficulty: event.target.value as Difficulty })}
        >
          <option value="easy">入门 · 从容</option>
          <option value="advanced">高手 · 审势</option>
          <option value="master">大师 · 纵深推演</option>
        </select>
      </label>
      <label className="config-label">
        计时方式
        <select
          className="select-control"
          aria-label="计时方式"
          value={timerMode}
          onChange={(event) => startNewGame({ timerMode: event.target.value as TimerMode })}
        >
          <option value="casual">休闲 · 不计时</option>
          <option value="challenge">挑战 · 每回合 30 秒</option>
        </select>
      </label>
      <label className="config-label">
        你的棋色
        <select
          className="select-control"
          aria-label="你的棋色"
          value={settings.playerColor}
          disabled={mode === "local"}
          onChange={(event) => startNewGame({ playerColor: event.target.value as StoredPlayerColor })}
        >
          <option value="black">黑棋 · 先行</option>
          <option value="white">白棋 · 后手</option>
          <option value="random">随机执色</option>
        </select>
      </label>
    </div>
  );

  return (
    <main className="game-root">
      <header className="game-header" inert={showSettings || showResult}>
        <div className="brand">
          <span className="brand-seal" aria-hidden="true">弈</span>
          <div className="brand-copy">
            <h1>弈境·黑白</h1>
            <p>高级智能黑白棋</p>
          </div>
        </div>
        <div className="header-actions">
          <button
            className="icon-button"
            type="button"
            aria-label={settings.muted ? "开启音效" : "关闭音效"}
            data-testid="sound-toggle"
            onClick={toggleSound}
          >
            {settings.muted ? "静" : "音"}
          </button>
          <button
            className="icon-button"
            type="button"
            aria-label="打开对局设置"
            data-testid="settings-open"
            onClick={openSettings}
          >
            设
          </button>
        </div>
      </header>

      <div className="game-layout" inert={showSettings || showResult}>
        <aside className="side-panel glass-panel" aria-label="对局设置与战绩">
          <p className="panel-eyebrow">Match room</p>
          <h2 className="panel-title">对弈席</h2>
          {renderPlayerCard("black")}
          {renderPlayerCard("white")}
          {settingsControls}
          <div className="stats-strip" aria-label={`${DIFFICULTY_LABELS[difficulty]}难度战绩`}>
            <div className="stat-item"><strong>{currentStats.wins}</strong><span>胜</span></div>
            <div className="stat-item"><strong>{currentStats.losses}</strong><span>负</span></div>
            <div className="stat-item"><strong>{currentStats.draws}</strong><span>和</span></div>
          </div>
          <div className="action-row">
            <button className="action-button" type="button" data-testid="new-game" onClick={() => startNewGame()}>
              新开一局
            </button>
          </div>
        </aside>

        <section className="arena" aria-label="黑白棋对局">
          <div className="mobile-scorebar">
            {renderPlayerCard("black", true)}
            {renderPlayerCard("white", true)}
          </div>
          <div className="match-strip" aria-label="双方状态">
            <div className="match-player">
              <span className="mini-disc black" aria-hidden="true" />
              <div><strong>{playerName("black")}</strong><small>{game.turn === "black" ? "当前回合" : "等待落子"}</small></div>
            </div>
            <div className={`timer-orb${timerMode === "casual" ? " casual" : ""}${timerMode === "challenge" && activeTimer <= 8 ? " low" : ""}`} aria-label={timerMode === "challenge" ? `本回合剩余 ${activeTimer} 秒` : "休闲模式"}>
              {timerMode === "challenge" ? activeTimer : "雅局"}
            </div>
            <div className="match-player right">
              <span className="mini-disc white" aria-hidden="true" />
              <div><strong>{playerName("white")}</strong><small>{game.turn === "white" ? "当前回合" : "等待落子"}</small></div>
            </div>
          </div>

          <div className="board-frame">
            <div className="board-grid" role="grid" aria-label="8 乘 8 黑白棋盘" data-testid="reversi-board">
              {Array.from({ length: 64 }, (_, index) => {
                const disc = getDiscAt(displayPosition, index);
                const legal = replayStep === null && canPlay && legalMoves.includes(index);
                const flips = legal ? getFlips(game, index).length : 0;
                const notation = indexToNotation(index);
                const ariaLabel = disc
                  ? `${notation}，${PLAYER_LABELS[disc]}棋`
                  : legal
                    ? `${notation}，可落子，将翻转 ${flips} 枚棋子`
                    : `${notation}，空位`;
                return (
                  <button
                    key={index}
                    ref={(node) => { cellRefs.current[index] = node; }}
                    type="button"
                    role="gridcell"
                    tabIndex={focusedCell === index ? 0 : -1}
                    className={`board-cell${legal ? " legal" : ""}${hint?.move === index && replayStep === null ? " hinted" : ""}${lastMove === index && replayStep === null ? " last-move" : ""}`}
                    aria-label={ariaLabel}
                    aria-disabled={!legal}
                    data-testid={`board-cell-${index}`}
                    onFocus={() => setFocusedCell(index)}
                    onClick={() => handleCell(index)}
                    onKeyDown={(event) => handleBoardKey(event, index)}
                  >
                    {disc && <span key={`${index}-${disc}`} className={`disc ${disc}`} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="turn-banner" role="status" aria-live="polite" data-testid="turn-status">
            {isThinking && <span className="thinking-dot" aria-hidden="true" />}
            {statusText}
          </div>
          {replayStep !== null && (
            <div className="replay-controls replay-dock" aria-label="复盘控制">
              <button className="replay-button" type="button" aria-label="回到开局" onClick={() => setReplayStep(0)}>⏮</button>
              <button className="replay-button" type="button" aria-label="上一步" disabled={replayStep <= 0} onClick={() => setReplayStep(Math.max(0, replayStep - 1))}>‹</button>
              <span>{replayStep} / {game.history.length}</span>
              <button className="replay-button" type="button" aria-label="下一步" disabled={replayStep >= game.history.length} onClick={() => setReplayStep(Math.min(game.history.length, replayStep + 1))}>›</button>
              <button className="replay-button" type="button" aria-label="查看终局" onClick={() => setReplayStep(game.history.length)}>⏭</button>
              <button className="replay-button replay-exit" type="button" onClick={() => setReplayStep(null)}>退出</button>
            </div>
          )}
        </section>

        <aside className="side-panel glass-panel" aria-label="局势分析与棋谱">
          <p className="panel-eyebrow">Intelligence</p>
          <h2 className="panel-title">局势研判</h2>
          <div className="insight-card">
            <h3>棋面占比</h3>
            <div className="analysis-meter" aria-hidden="true"><span style={{ width: `${blackShare}%` }} /></div>
            <div className="analysis-labels"><span>黑 {score.black}</span><span>白 {score.white}</span></div>
          </div>
          <div className="insight-card" data-testid="hint-analysis">
            <h3>{hint ? `${indexToNotation(hint.move ?? 0)} · 智能提示` : "智能提示"}</h3>
            <p>{hint ? `${hint.reason}。本步翻转 ${hint.flipped.length} 枚，但推荐依据来自纵深局面价值。` : "提示会评估角点、稳定边线与对手行动力，不会简单追求当下翻子最多。"}</p>
          </div>
          <div className="insight-card">
            <h3>本局棋谱 · {moveHistory.length} 手</h3>
            {moveHistory.length === 0 ? (
              <p className="empty-copy">首枚棋子落下后，完整行棋记录会出现在这里。</p>
            ) : (
              <ol className="move-list">
                {moveHistory.slice().reverse().map((move, reverseIndex) => (
                  <li key={`${move.player}-${move.index}-${reverseIndex}`}>
                    <span>{moveHistory.length - reverseIndex}. {PLAYER_LABELS[move.player]}</span>
                    <strong>{move.notation}</strong>
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className="action-row">
            <button className="action-button" type="button" data-testid="undo" disabled={game.status !== "playing" || game.history.length === 0 || isThinking} onClick={undo}>↶ 悔棋</button>
            <button className="action-button" type="button" data-testid="hint" disabled={!canPlay} onClick={requestHint}>◇ 提示</button>
          </div>
        </aside>
      </div>

      <nav className="mobile-actions" aria-label="对局操作" inert={showSettings || showResult}>
        <button className="mobile-action" type="button" disabled={game.status !== "playing" || game.history.length === 0 || isThinking} onClick={undo}>↶<span>悔棋</span></button>
        <button className="mobile-action" type="button" disabled={!canPlay} onClick={requestHint}>◇<span>提示</span></button>
        <button className="mobile-action" type="button" onClick={() => startNewGame()}>＋<span>新局</span></button>
        <button className="mobile-action" type="button" onClick={openSettings}>设<span>设置</span></button>
      </nav>

      {showSettings && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowSettings(false); }}>
          <section ref={settingsDialogRef} className="game-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
            <h2 id="settings-title">对局设置</h2>
            <p className="dialog-subtitle">调整选项会立即开启一盘新棋，当前战绩会保留。</p>
            {settingsControls}
            <div className="stats-strip">
              <div className="stat-item"><strong>{currentStats.wins}</strong><span>胜</span></div>
              <div className="stat-item"><strong>{currentStats.losses}</strong><span>负</span></div>
              <div className="stat-item"><strong>{currentStats.draws}</strong><span>和</span></div>
            </div>
            <div className="dialog-actions">
              <button className="ghost-button" type="button" onClick={toggleSound}>{settings.muted ? "开启音效" : "关闭音效"}</button>
              <button className="primary-button" type="button" data-testid="settings-close" onClick={() => setShowSettings(false)}>返回棋局</button>
            </div>
          </section>
        </div>
      )}

      {showResult && game.result && (
        <div className="dialog-backdrop" role="presentation">
          <section ref={resultDialogRef} className="game-dialog" role="dialog" aria-modal="true" aria-labelledby="result-title" data-testid="result-dialog">
            <p className="panel-eyebrow" style={{ textAlign: "center" }}>Final position</p>
            <h2 id="result-title">{resultTitle(game, mode, humanColor)}</h2>
            <p className="dialog-subtitle">终局已定，棋盘仍为你保留最后的推演。</p>
            <div className="result-score">
              <div><strong>{game.result.black}</strong><span>黑棋</span></div>
              <span>比</span>
              <div><strong>{game.result.white}</strong><span>白棋</span></div>
            </div>
            <div className="dialog-actions">
              <button className="ghost-button" type="button" onClick={() => { setReplayStep(game.history.length); setShowResult(false); }}>复盘棋局</button>
              <button className="primary-button" type="button" onClick={() => startNewGame()}>再弈一局</button>
            </div>
          </section>
        </div>
      )}

      {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}
      <p className="sr-only" aria-live="polite">当前黑棋 {score.black} 枚，白棋 {score.white} 枚。{statusText}</p>
    </main>
  );
}
