import { ApiError } from "./errors";

const MAX_JSON_BODY_LENGTH = 16_384;

export function assertAuthContext(auth: { userId?: unknown; sessionId?: unknown }): asserts auth is {
  userId: string;
  sessionId: string;
} {
  if (
    typeof auth.userId !== "string" ||
    auth.userId.trim().length < 3 ||
    typeof auth.sessionId !== "string" ||
    auth.sessionId.trim().length < 3
  ) {
    throw new ApiError(401, "unauthorized", "需要有效的登录会话。");
  }
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new ApiError(400, "bad_request", "请求体必须使用 application/json。");
  }

  const text = await request.text();
  if (!text || text.length > MAX_JSON_BODY_LENGTH) {
    throw new ApiError(400, "bad_request", "请求体为空或过大。");
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "请求体不是有效的 JSON。");
  }
  if (!isObject(value)) {
    throw new ApiError(400, "validation_failed", "请求体必须是 JSON 对象。");
  }
  return value;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new ApiError(400, "validation_failed", "请求包含不支持的字段。", {
      fields: unknown,
    });
  }
}

export function optionalString(
  value: unknown,
  field: string,
  options: { min: number; max: number; nullable: true; trim?: boolean },
): string | null | undefined;
export function optionalString(
  value: unknown,
  field: string,
  options: { min: number; max: number; nullable?: false; trim?: boolean },
): string | undefined;
export function optionalString(
  value: unknown,
  field: string,
  options: { min: number; max: number; nullable?: boolean; trim?: boolean },
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null && options.nullable) return null;
  if (typeof value !== "string") {
    throw fieldError(field, "必须是字符串。");
  }
  const parsed = options.trim === false ? value : value.trim();
  if (parsed.length < options.min || parsed.length > options.max) {
    throw fieldError(field, `长度必须在 ${options.min}-${options.max} 个字符之间。`);
  }
  return parsed;
}

export function requiredString(
  value: unknown,
  field: string,
  options: { min: number; max: number; trim?: boolean },
): string {
  const parsed = optionalString(value, field, options);
  if (parsed === undefined || parsed === null) {
    throw fieldError(field, "不能为空。");
  }
  return parsed;
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw fieldError(field, "必须是布尔值。");
  }
  return value;
}

export function requiredEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw fieldError(field, `必须是以下值之一：${allowed.join("、")}。`);
  }
  return value as T;
}

export function parseLimit(value: string | null, defaultValue = 20, max = 50): number {
  if (value === null || value === "") return defaultValue;
  if (!/^\d+$/.test(value)) {
    throw fieldError("limit", "必须是正整数。");
  }
  const limit = Number(value);
  if (limit < 1 || limit > max) {
    throw fieldError("limit", `必须在 1-${max} 之间。`);
  }
  return limit;
}

export function fieldError(field: string, message: string): ApiError {
  return new ApiError(400, "validation_failed", `${field}${message}`, { field });
}
