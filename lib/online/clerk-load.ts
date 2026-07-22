export const CLERK_LOAD_TIMEOUT_MS = 3_000;

export const CLERK_LOAD_ERROR_REASON =
  "登录服务加载失败，已自动切换为游客模式，可继续体验单机棋局。";

export const CLERK_LOAD_TIMEOUT_REASON =
  "登录服务加载超时，已自动切换为游客模式，可继续体验单机棋局。";

export type ClerkInitializationResult =
  | { status: "ready"; reason: null }
  | { status: "failed"; reason: string; cause: "error" | "timeout" };

type TimerHandle = unknown;

export interface ClerkInitializationGuardOptions {
  timeoutMs?: number;
  scheduleTimeout?: (callback: () => void, delayMs: number) => TimerHandle;
  clearScheduledTimeout?: (handle: TimerHandle) => void;
}

class ClerkInitializationTimeoutError extends Error {
  constructor() {
    super("Clerk initialization timed out");
    this.name = "ClerkInitializationTimeoutError";
  }
}

/**
 * Converts Clerk's asynchronous loading lifecycle into a bounded, user-safe
 * result. Neither thrown SDK errors nor timeout details are exposed to the UI.
 */
export async function guardClerkInitialization(
  initialize: () => void | PromiseLike<void>,
  options: ClerkInitializationGuardOptions = {},
): Promise<ClerkInitializationResult> {
  const timeoutMs = options.timeoutMs ?? CLERK_LOAD_TIMEOUT_MS;
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((callback: () => void, delayMs: number) => globalThis.setTimeout(callback, delayMs));
  const clearScheduledTimeout =
    options.clearScheduledTimeout ??
    ((handle: TimerHandle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  let timeoutHandle: TimerHandle;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = scheduleTimeout(
      () => reject(new ClerkInitializationTimeoutError()),
      timeoutMs,
    );
  });

  try {
    await Promise.race([Promise.resolve().then(initialize), timeout]);
    return { status: "ready", reason: null };
  } catch (error) {
    if (error instanceof ClerkInitializationTimeoutError) {
      return {
        status: "failed",
        cause: "timeout",
        reason: CLERK_LOAD_TIMEOUT_REASON,
      };
    }
    return {
      status: "failed",
      cause: "error",
      reason: CLERK_LOAD_ERROR_REASON,
    };
  } finally {
    clearScheduledTimeout(timeoutHandle!);
  }
}
