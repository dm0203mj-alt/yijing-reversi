import { BOARD_CELLS, type Player } from "../reversi/types";
import {
  ONLINE_PROTOCOL_VERSION,
  type ClientCommand,
  type OnlineGameSnapshot,
  type OnlineMatchMode,
  type OnlineQueueMode,
  type RealtimePurpose,
  type ServerEvent,
} from "./types";

const MAX_U64 = (BigInt(1) << BigInt(64)) - BigInt(1);
const COMMAND_ID_PATTERN = /^[A-Za-z0-9_-]{8,96}$/;
const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{8,96}$/;
const PLAYER_ID_PATTERN = /^[A-Z0-9]{8}$/;
const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

export class ProtocolValidationError extends Error {
  readonly code = "invalid_protocol_message";

  constructor(message: string) {
    super(message);
    this.name = "ProtocolValidationError";
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProtocolValidationError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string, max = 255): string {
  if (typeof value !== "string" || !value || value.length > max) {
    throw new ProtocolValidationError(`${label} must be a non-empty string`);
  }
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ProtocolValidationError(`${label} must be a finite number`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  const number = finiteNumber(value, label);
  if (!Number.isInteger(number) || number < 0) {
    throw new ProtocolValidationError(`${label} must be a non-negative integer`);
  }
  return number;
}

export function isRealtimePurpose(value: unknown): value is RealtimePurpose {
  return value === "lobby" || value === "queue" || value === "game";
}

export function isOnlineQueueMode(value: unknown): value is OnlineQueueMode {
  return value === "ranked" || value === "casual";
}

export function isOnlineMatchMode(value: unknown): value is OnlineMatchMode {
  return isOnlineQueueMode(value) || value === "friend";
}

export function parseBoardMask(value: unknown, label = "board mask"): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) {
    throw new ProtocolValidationError(`${label} must be an unsigned decimal string`);
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new ProtocolValidationError(`${label} is not a valid integer`);
  }
  if (parsed > MAX_U64) throw new ProtocolValidationError(`${label} exceeds 64 bits`);
  return value;
}

function parseBaseCommand(value: unknown) {
  const message = record(value, "message");
  if (message.v !== ONLINE_PROTOCOL_VERSION) {
    throw new ProtocolValidationError("unsupported protocol version");
  }
  const type = stringValue(message.type, "type", 40);
  const commandId = stringValue(message.commandId, "commandId", 96);
  if (!COMMAND_ID_PATTERN.test(commandId)) {
    throw new ProtocolValidationError("commandId has an invalid format");
  }
  const sentAt = nonNegativeInteger(message.sentAt, "sentAt");
  const payload = record(message.payload, "payload");
  return { type, commandId, sentAt, payload };
}

function matchId(value: unknown): string {
  const id = stringValue(value, "matchId", 96);
  if (!MATCH_ID_PATTERN.test(id)) throw new ProtocolValidationError("matchId has an invalid format");
  return id;
}

function opaqueId(value: unknown, label: string): string {
  const id = stringValue(value, label, 96);
  if (!COMMAND_ID_PATTERN.test(id)) {
    throw new ProtocolValidationError(`${label} has an invalid format`);
  }
  return id;
}

function playerId(value: unknown): string {
  const id = stringValue(value, "playerId", 8);
  if (!PLAYER_ID_PATTERN.test(id)) {
    throw new ProtocolValidationError("playerId must be 8 uppercase letters or digits");
  }
  return id;
}

function roomCode(value: unknown): string {
  const code = stringValue(value, "roomCode", 6);
  if (!ROOM_CODE_PATTERN.test(code)) {
    throw new ProtocolValidationError("roomCode must be a valid 6-character room code");
  }
  return code;
}

function friendTurnDuration(value: unknown): 15_000 | 30_000 | 60_000 {
  if (value !== 15_000 && value !== 30_000 && value !== 60_000) {
    throw new ProtocolValidationError("turnDurationMs must be 15000, 30000, or 60000");
  }
  return value;
}

/** Parse every command arriving from an untrusted WebSocket client. */
export function parseClientCommand(value: unknown): ClientCommand {
  const { type, commandId, sentAt, payload } = parseBaseCommand(value);
  const base = { v: ONLINE_PROTOCOL_VERSION, type, commandId, sentAt, payload };

  switch (type) {
    case "move.submit": {
      const index = nonNegativeInteger(payload.index, "index");
      if (index >= BOARD_CELLS) throw new ProtocolValidationError("index must be from 0 to 63");
      return {
        ...base,
        type,
        payload: {
          matchId: matchId(payload.matchId),
          expectedRevision: nonNegativeInteger(payload.expectedRevision, "expectedRevision"),
          index,
        },
      };
    }
    case "match.resume":
      return {
        ...base,
        type,
        payload: {
          matchId: matchId(payload.matchId),
          lastSeenRevision: nonNegativeInteger(payload.lastSeenRevision, "lastSeenRevision"),
        },
      };
    case "match.confirm":
      return { ...base, type, payload: { matchId: matchId(payload.matchId) } };
    case "match.resign":
      return {
        ...base,
        type,
        payload: {
          matchId: matchId(payload.matchId),
          expectedRevision: nonNegativeInteger(payload.expectedRevision, "expectedRevision"),
        },
      };
    case "queue.join": {
      if (!isOnlineQueueMode(payload.mode)) {
        throw new ProtocolValidationError("mode must be ranked or casual");
      }
      const elo = nonNegativeInteger(payload.elo, "elo");
      if (elo > 5000) throw new ProtocolValidationError("elo must not exceed 5000");
      return { ...base, type, payload: { mode: payload.mode, elo } };
    }
    case "queue.leave":
      return { ...base, type, payload: {} };
    case "friend.invite":
      return {
        ...base,
        type,
        payload: {
          playerId: playerId(payload.playerId),
          roomCode: roomCode(payload.roomCode),
          turnDurationMs: friendTurnDuration(payload.turnDurationMs),
        },
      };
    case "friend.invite.decline":
      return {
        ...base,
        type,
        payload: { inviteId: opaqueId(payload.inviteId, "inviteId") },
      };
    case "presence.query": {
      if (!Array.isArray(payload.playerIds) || payload.playerIds.length > 50) {
        throw new ProtocolValidationError("playerIds must be an array with at most 50 entries");
      }
      const playerIds = [...new Set(payload.playerIds.map((id) => playerId(id)))];
      return { ...base, type, payload: { playerIds } };
    }
    case "chat.send": {
      const text = stringValue(payload.text, "text", 80).trim();
      if (!text || /[\u0000-\u001f\u007f]/u.test(text) || /https?:\/\//iu.test(text)) {
        throw new ProtocolValidationError("chat text is not allowed");
      }
      return { ...base, type, payload: { matchId: matchId(payload.matchId), text } };
    }
    case "emote.send": {
      const emote = stringValue(payload.emote, "emote", 24);
      return { ...base, type, payload: { matchId: matchId(payload.matchId), emote } };
    }
    case "ping":
      return {
        ...base,
        type,
        payload: { clientNow: nonNegativeInteger(payload.clientNow, "clientNow") },
      };
    default:
      throw new ProtocolValidationError(`unsupported command type: ${type}`);
  }
}

function isPlayer(value: unknown): value is Player {
  return value === "black" || value === "white";
}

/**
 * Runtime guard used by the browser before accepting a server snapshot. The
 * server is authoritative, but transport input is still treated as untrusted.
 */
export function isOnlineGameSnapshot(value: unknown): value is OnlineGameSnapshot {
  try {
    const snapshot = record(value, "snapshot");
    matchId(snapshot.matchId);
    nonNegativeInteger(snapshot.revision, "revision");
    if (!isOnlineMatchMode(snapshot.mode)) return false;
    if (!isPlayer(snapshot.turn)) return false;
    parseBoardMask(snapshot.blackMask, "blackMask");
    parseBoardMask(snapshot.whiteMask, "whiteMask");
    const black = BigInt(snapshot.blackMask as string);
    const white = BigInt(snapshot.whiteMask as string);
    if ((black & white) !== BigInt(0)) return false;
    if (!Array.isArray(snapshot.moveLog) || !Array.isArray(snapshot.legalMoves)) return false;
    if (!record(snapshot.players, "players").black || !record(snapshot.players, "players").white) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function parseServerEvent(value: unknown): ServerEvent {
  const message = record(value, "event");
  if (message.v !== ONLINE_PROTOCOL_VERSION) {
    throw new ProtocolValidationError("unsupported protocol version");
  }
  const type = stringValue(message.type, "type", 40);
  const eventId = stringValue(message.eventId, "eventId", 96);
  const sentAt = nonNegativeInteger(message.sentAt, "sentAt");
  const payload = record(message.payload, "payload");

  if (type === "match.snapshot" && !isOnlineGameSnapshot(payload)) {
    throw new ProtocolValidationError("invalid match snapshot");
  }

  if (type === "friend.invite.received") {
    opaqueId(payload.inviteId, "inviteId");
    roomCode(payload.roomCode);
    friendTurnDuration(payload.turnDurationMs);
    const from = record(payload.from, "from");
    playerId(from.playerId);
    stringValue(from.displayName, "displayName", 48);
    if (from.avatarUrl !== null) {
      stringValue(from.avatarUrl, "avatarUrl", 2048);
    }
  }
  if (type === "friend.invite.declined") {
    opaqueId(payload.inviteId, "inviteId");
    playerId(payload.byPlayerId);
  }
  if (type === "presence.snapshot") {
    if (!Array.isArray(payload.players) || payload.players.length > 50) {
      throw new ProtocolValidationError("presence players must be an array with at most 50 entries");
    }
    for (const entry of payload.players) {
      const presence = record(entry, "presence player");
      playerId(presence.playerId);
      if (
        presence.status !== "online" &&
        presence.status !== "playing" &&
        presence.status !== "offline"
      ) {
        throw new ProtocolValidationError("presence status is invalid");
      }
    }
  }

  const supported = new Set([
    "connection.ready",
    "queue.status",
    "match.found",
    "match.snapshot",
    "friend.invite.received",
    "friend.invite.declined",
    "presence.snapshot",
    "command.ack",
    "command.reject",
    "chat.message",
    "emote.message",
    "pong",
    "rating.changed",
    "error",
  ]);
  if (!supported.has(type)) throw new ProtocolValidationError(`unsupported event type: ${type}`);
  return { v: ONLINE_PROTOCOL_VERSION, type, eventId, sentAt, payload } as ServerEvent;
}
