import assert from "node:assert/strict";
import test from "node:test";

import {
  OnlineSocketClient,
  type WebSocketLike,
} from "../lib/online/socket-client";
import type {
  OnlineGameSnapshot,
  ServerEvent,
} from "../lib/online/types";

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  message(event: ServerEvent): void {
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent<string>);
  }

  serverClose(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "network", wasClean: false } as CloseEvent);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: code === 1000 } as CloseEvent);
  }
}

interface ScheduledTask {
  callback: () => void;
  delay: number;
  cancelled: boolean;
}

function fakeScheduler() {
  const tasks: ScheduledTask[] = [];
  const setTimeout = ((callback: () => void, delay = 0) => {
    const task = { callback, delay, cancelled: false };
    tasks.push(task);
    return task;
  }) as unknown as typeof globalThis.setTimeout;
  const clearTimeout = ((handle: ScheduledTask) => {
    handle.cancelled = true;
  }) as unknown as typeof globalThis.clearTimeout;
  const next = () => {
    const task = tasks.find((candidate) => !candidate.cancelled);
    if (!task) throw new Error("No scheduled task");
    task.cancelled = true;
    task.callback();
    return task.delay;
  };
  const activeDelays = () => tasks.filter((task) => !task.cancelled).map((task) => task.delay);
  return { setTimeout, clearTimeout, next, activeDelays };
}

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function snapshot(revision: number, serverNow = 10_000): OnlineGameSnapshot {
  return {
    matchId: "match_0001",
    revision,
    mode: "ranked",
    status: "playing",
    blackMask: "34628173824",
    whiteMask: "68853694464",
    turn: "black",
    consecutivePasses: 0,
    moveLog: [],
    score: { black: 2, white: 2, empty: 60 },
    players: {
      black: {
        userId: "user_black",
        playerId: "10000001",
        displayName: "Black",
        avatarUrl: null,
        color: "black",
        connected: true,
        pingMs: null,
      },
      white: {
        userId: "user_white",
        playerId: "10000002",
        displayName: "White",
        avatarUrl: null,
        color: "white",
        connected: true,
        pingMs: null,
      },
    },
    turnDurationMs: 15_000,
    turnStartedAt: 9_000,
    deadlineAt: 24_000,
    serverNow,
    remainingMs: 14_000,
    timeoutCounts: { black: 0, white: 0 },
    disconnectDeadlines: { black: null, white: null },
    legalMoves: [19, 26, 37, 44],
    result: null,
  };
}

function event<T extends ServerEvent["type"]>(
  type: T,
  payload: Extract<ServerEvent, { type: T }>["payload"],
  sequence: number,
): Extract<ServerEvent, { type: T }> {
  return {
    v: 1,
    type,
    eventId: `event_${sequence.toString().padStart(4, "0")}`,
    sentAt: sequence,
    payload,
  } as Extract<ServerEvent, { type: T }>;
}

function setupClient(options: { now?: () => number; scheduler?: ReturnType<typeof fakeScheduler> } = {}) {
  const sockets: FakeWebSocket[] = [];
  const urls: string[] = [];
  let nextCommand = 0;
  const client = new OnlineSocketClient({
    apiClient: {
      getRealtimeTicket: async (request) => ({
        ticket: `ticket-${request.purpose}`,
        expiresAt: 45_000,
        expiresIn: 45,
        purpose: request.purpose,
        target: "game:match_0001",
      }),
    },
    realtimeBaseUrl: "https://online.example",
    purpose: "game",
    matchId: "match_0001",
    webSocketFactory: (url) => {
      urls.push(url);
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
    commandId: () => `command_${(++nextCommand).toString().padStart(4, "0")}`,
    now: options.now ?? (() => 9_500),
    random: () => 0.5,
    setTimeout: options.scheduler?.setTimeout,
    clearTimeout: options.scheduler?.clearTimeout,
    pingIntervalMs: 0,
  });
  return { client, sockets, urls };
}

test("connects with a short-lived ticket and resumes from the last authoritative revision", async () => {
  const { client, sockets, urls } = setupClient();
  client.connect();
  await flushPromises();

  assert.equal(sockets.length, 1);
  const url = new URL(urls[0]);
  assert.equal(url.protocol, "wss:");
  assert.equal(url.pathname, "/realtime");
  assert.equal(url.searchParams.get("ticket"), "ticket-game");
  assert.equal(url.searchParams.get("purpose"), "game");
  assert.equal(url.searchParams.get("matchId"), "match_0001");

  sockets[0].open();
  const resume = JSON.parse(sockets[0].sent[0]) as Record<string, unknown>;
  assert.equal(resume.type, "match.resume");
  assert.deepEqual(resume.payload, { matchId: "match_0001", lastSeenRevision: 0 });

  sockets[0].message(event("match.snapshot", snapshot(2), 1));
  sockets[0].message(event("match.snapshot", snapshot(1), 2));
  assert.equal(client.getSnapshot().gameSnapshot?.revision, 2);
  assert.equal(client.getSnapshot().serverTimeOffsetMs, 500);
});

test("submitting a move stays pending without locally changing the board", async () => {
  const { client, sockets } = setupClient();
  client.connect();
  await flushPromises();
  sockets[0].open();
  sockets[0].message(event("match.snapshot", snapshot(4), 1));
  const authoritativeBefore = client.getSnapshot().gameSnapshot;

  const commandId = client.submitMove(19);
  const move = JSON.parse(sockets[0].sent.at(-1)!) as {
    type: string;
    commandId: string;
    payload: Record<string, unknown>;
  };
  assert.equal(move.type, "move.submit");
  assert.equal(move.commandId, commandId);
  assert.deepEqual(move.payload, { matchId: "match_0001", expectedRevision: 4, index: 19 });
  assert.strictEqual(client.getSnapshot().gameSnapshot, authoritativeBefore);
  assert.equal(client.getSnapshot().gameSnapshot?.blackMask, "34628173824");
  assert.equal(client.getSnapshot().pendingMove?.commandId, commandId);

  sockets[0].message(event("command.ack", { commandId, revision: 5 }, 2));
  assert.equal(client.getSnapshot().pendingMove, null);
});

test("calibrates latency and server time from pong", async () => {
  let now = 1_000;
  const { client, sockets } = setupClient({ now: () => now });
  client.connect();
  await flushPromises();
  sockets[0].open();

  client.ping();
  now = 1_120;
  sockets[0].message(event("pong", { clientNow: 1_000, serverNow: 5_060 }, 1));
  assert.equal(client.getSnapshot().latencyMs, 120);
  assert.equal(client.getSnapshot().serverTimeOffsetMs, 4_000);
});

test("reconnects with capped 0.5, 1, 2, and 5 second backoff", async () => {
  const scheduler = fakeScheduler();
  const { client, sockets } = setupClient({ scheduler });
  client.connect();
  await flushPromises();
  sockets[0].open();

  const observed: number[] = [];
  sockets[0].serverClose();
  observed.push(scheduler.next());
  await flushPromises();
  sockets[1].open();
  sockets[1].serverClose();
  observed.push(scheduler.next());
  await flushPromises();
  sockets[2].open();
  sockets[2].serverClose();
  observed.push(scheduler.next());
  await flushPromises();
  sockets[3].open();
  sockets[3].serverClose();
  observed.push(scheduler.activeDelays()[0]);

  assert.deepEqual(observed, [500, 1_000, 2_000, 5_000]);
  assert.equal(client.getSnapshot().connectionState, "reconnecting");
});

test("exposes friend invitation, decline, and presence commands", async () => {
  const sockets: FakeWebSocket[] = [];
  let nextCommand = 0;
  const client = new OnlineSocketClient({
    apiClient: {
      getRealtimeTicket: async () => ({
        ticket: "ticket-lobby",
        expiresAt: 45_000,
        expiresIn: 45,
        purpose: "lobby",
        target: "matchmaker:global",
      }),
    },
    realtimeBaseUrl: "https://online.example",
    purpose: "lobby",
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
    commandId: () => `command_${(++nextCommand).toString().padStart(4, "0")}`,
    pingIntervalMs: 0,
  });
  client.connect();
  await flushPromises();
  sockets[0].open();

  client.inviteFriend("PLAYER02", "ABC234", 30_000);
  client.declineFriendInvite("invite_0001");
  client.queryPresence(["PLAYER02", "PLAYER03"]);

  const commands = sockets[0].sent.slice(-3).map((message) => JSON.parse(message));
  assert.deepEqual(
    commands.map((command) => command.type),
    ["friend.invite", "friend.invite.decline", "presence.query"],
  );
  assert.deepEqual(commands[0].payload, {
    playerId: "PLAYER02",
    roomCode: "ABC234",
    turnDurationMs: 30_000,
  });
  assert.deepEqual(commands[2].payload, { playerIds: ["PLAYER02", "PLAYER03"] });
});

test("exposes confirmation, resignation, chat, and emote commands", async () => {
  const { client, sockets } = setupClient();
  client.connect();
  await flushPromises();
  sockets[0].open();
  sockets[0].message(event("match.snapshot", snapshot(3), 1));

  client.confirmMatch();
  client.sendChat("  好棋  ");
  client.sendEmote("好棋");
  client.resignMatch();

  const types = sockets[0].sent.slice(-4).map((message) => JSON.parse(message).type as string);
  assert.deepEqual(types, ["match.confirm", "chat.send", "emote.send", "match.resign"]);
  const chat = JSON.parse(sockets[0].sent.at(-3)!) as { payload: { text: string } };
  assert.equal(chat.payload.text, "好棋");
});
