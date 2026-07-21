export type ApiErrorCode =
  | "bad_request"
  | "invalid_json"
  | "validation_failed"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "profile_not_found"
  | "player_not_found"
  | "friend_request_not_found"
  | "already_friends"
  | "blocked_relationship"
  | "duplicate_report"
  | "method_not_allowed";

export class ApiError extends Error {
  readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

export function mapDatabaseError(error: unknown, fallbackMessage: string): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/profiles\.handle_key|profiles_handle_key_unique/i.test(message)) {
    throw new ApiError(409, "conflict", "该用户名已被使用。", { field: "username" });
  }
  if (/UNIQUE constraint failed/i.test(message)) {
    throw new ApiError(409, "conflict", fallbackMessage);
  }
  throw error;
}
