import type { BootstrapInput, CreateReportInput, ProfilePatch } from "../db/models";
import { ApiError } from "./errors";
import type { ApiData, ApiHandlerContext } from "./types";
import {
  assertAuthContext,
  optionalString,
  parseLimit,
  readJsonObject,
  rejectUnknownFields,
  requiredEnum,
  requiredString,
} from "./validation";

const PLAYER_ID_PATTERN = /^[A-Z0-9]{8}$/;
const REPORT_REASONS = ["abuse", "cheating", "spam", "inappropriate_name", "other"] as const;
const REPORT_TARGETS = ["user", "match", "chat_message"] as const;

export async function handleApiRequest(
  request: Request,
  context: ApiHandlerContext,
): Promise<ApiData> {
  assertAuthContext(context.auth);
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);

  if (path === "/api/me/bootstrap") {
    requireMethod(request, "POST");
    if (!context.clerkBootstrap) {
      throw new Error("Trusted Clerk identity is required for profile bootstrap");
    }
    return {
      profile: await context.repository.bootstrapProfile(
        context.auth.userId,
        await bootstrapBody(request, context.clerkBootstrap),
      ),
    };
  }
  if (path === "/api/me") {
    if (request.method === "GET") {
      return { profile: await context.repository.getMe(context.auth.userId) };
    }
    if (request.method === "PATCH") {
      return { profile: await context.repository.updateMe(context.auth.userId, await profilePatch(request)) };
    }
    throw methodError(["GET", "PATCH"]);
  }
  if (path === "/api/players/search") {
    requireMethod(request, "GET");
    const query = requiredString(url.searchParams.get("q"), "q", { min: 1, max: 32 });
    const limit = parseLimit(url.searchParams.get("limit"), 20, 20);
    return { players: await context.repository.searchPlayers(context.auth.userId, query, limit) };
  }
  if (path === "/api/friends") {
    requireMethod(request, "GET");
    return { friends: await context.repository.listFriends(context.auth.userId) };
  }
  if (path === "/api/friends/requests") {
    if (request.method === "GET") {
      return { requests: await context.repository.listFriendRequests(context.auth.userId) };
    }
    if (request.method === "POST") {
      const playerId = await playerIdBody(request);
      return {
        request: await context.repository.sendFriendRequest(context.auth.userId, playerId),
      };
    }
    throw methodError(["GET", "POST"]);
  }

  const friendRequestAction = matchPath(path, /^\/api\/friends\/requests\/([^/]+)\/(accept|decline)$/);
  if (friendRequestAction) {
    requireMethod(request, "POST");
    const requestId = routeId(friendRequestAction[1], "requestId");
    return friendRequestAction[2] === "accept"
      ? {
          friendship: await context.repository.acceptFriendRequest(
            context.auth.userId,
            requestId,
          ),
        }
      : await context.repository.declineFriendRequest(context.auth.userId, requestId);
  }

  const friendDelete = matchPath(path, /^\/api\/friends\/([^/]+)$/);
  if (friendDelete) {
    requireMethod(request, "DELETE");
    return context.repository.deleteFriend(
      context.auth.userId,
      routePlayerId(friendDelete[1]),
    );
  }

  if (path === "/api/blocks") {
    if (request.method === "GET") {
      return { blocks: await context.repository.listBlocks(context.auth.userId) };
    }
    if (request.method === "POST") {
      return context.repository.blockPlayer(context.auth.userId, await playerIdBody(request));
    }
    throw methodError(["GET", "POST"]);
  }
  const unblock = matchPath(path, /^\/api\/blocks\/([^/]+)$/);
  if (unblock) {
    requireMethod(request, "DELETE");
    return context.repository.unblockPlayer(context.auth.userId, routePlayerId(unblock[1]));
  }

  if (path === "/api/matches") {
    requireMethod(request, "GET");
    return {
      matches: await context.repository.listMatches(
        context.auth.userId,
        parseLimit(url.searchParams.get("limit"), 20, 50),
      ),
    };
  }
  const matchDetail = matchPath(path, /^\/api\/matches\/([^/]+)$/);
  if (matchDetail) {
    requireMethod(request, "GET");
    return {
      match: await context.repository.getMatch(
        context.auth.userId,
        routeId(matchDetail[1], "matchId"),
      ),
    };
  }

  if (path === "/api/reports") {
    if (request.method === "GET") {
      return {
        reports: await context.repository.listReports(
          context.auth.userId,
          parseLimit(url.searchParams.get("limit"), 20, 50),
        ),
      };
    }
    if (request.method === "POST") {
      return {
        report: await context.repository.createReport(
          context.auth.userId,
          await reportBody(request),
          context.captureReportSnapshot,
        ),
      };
    }
    throw methodError(["GET", "POST"]);
  }

  throw new ApiError(404, "not_found", "接口不存在。");
}

async function bootstrapBody(
  request: Request,
  clerk: { username: string; displayName: string; avatarUrl: string | null; emailRecoveryEnabled: boolean },
): Promise<BootstrapInput> {
  const body = await readJsonObject(request);
  rejectUnknownFields(body, ["displayName"]);
  return {
    username: clerk.username,
    displayName:
      optionalString(body.displayName, "displayName", { min: 1, max: 48 }) ??
      clerk.displayName,
    avatarUrl: clerk.avatarUrl,
    emailRecoveryEnabled: clerk.emailRecoveryEnabled,
  };
}

async function profilePatch(request: Request): Promise<ProfilePatch> {
  const body = await readJsonObject(request);
  rejectUnknownFields(body, ["displayName", "bio"]);
  return {
    displayName: optionalString(body.displayName, "displayName", { min: 1, max: 48 }),
    bio: optionalString(body.bio, "bio", { min: 0, max: 160, nullable: true }),
  };
}

async function playerIdBody(request: Request): Promise<string> {
  const body = await readJsonObject(request);
  rejectUnknownFields(body, ["playerId"]);
  return validatePlayerId(requiredString(body.playerId, "playerId", { min: 8, max: 8 }));
}

async function reportBody(request: Request): Promise<CreateReportInput> {
  const body = await readJsonObject(request);
  rejectUnknownFields(body, [
    "targetType",
    "targetId",
    "reportedPlayerId",
    "contextMatchId",
    "reason",
    "details",
  ]);
  const targetType = requiredEnum(body.targetType, "targetType", REPORT_TARGETS);
  const targetId =
    targetType === "user"
      ? validatePlayerId(requiredString(body.targetId, "targetId", { min: 8, max: 8 }))
      : requiredString(body.targetId, "targetId", { min: 3, max: 96 });
  const reportedPlayerId = optionalString(body.reportedPlayerId, "reportedPlayerId", {
    min: 8,
    max: 8,
  });
  return {
    targetType,
    targetId,
    reportedPlayerId:
      reportedPlayerId === undefined || reportedPlayerId === null
        ? undefined
        : validatePlayerId(reportedPlayerId),
    contextMatchId: optionalString(body.contextMatchId, "contextMatchId", {
      min: 3,
      max: 96,
    }),
    reason: requiredEnum(body.reason, "reason", REPORT_REASONS),
    details: optionalString(body.details, "details", { min: 1, max: 1000 }),
  };
}

function validatePlayerId(value: string): string {
  const normalized = value.toUpperCase();
  if (!PLAYER_ID_PATTERN.test(normalized)) {
    throw new ApiError(400, "validation_failed", "playerId 必须是 8 位字母或数字。", {
      field: "playerId",
    });
  }
  return normalized;
}

function routePlayerId(value: string | undefined): string {
  return validatePlayerId(routeId(value, "playerId"));
}

function routeId(value: string | undefined, field: string): string {
  if (!value) throw new ApiError(400, "validation_failed", `${field}不能为空。`, { field });
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "validation_failed", `${field}编码无效。`, { field });
  }
  if (decoded.length < 3 || decoded.length > 96 || decoded.includes("/")) {
    throw new ApiError(400, "validation_failed", `${field}格式无效。`, { field });
  }
  return decoded;
}

function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function matchPath(path: string, pattern: RegExp): RegExpMatchArray | null {
  return path.match(pattern);
}

function requireMethod(request: Request, method: string): void {
  if (request.method !== method) throw methodError([method]);
}

function methodError(methods: string[]): ApiError {
  return new ApiError(405, "method_not_allowed", "请求方法不受支持。", { allow: methods });
}
