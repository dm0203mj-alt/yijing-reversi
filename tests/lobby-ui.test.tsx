import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthModal } from "../app/AuthModal";
import {
  Lobby,
  routeLobbyAuthAttempt,
  type FriendProfile,
  type LobbyPlayer,
} from "../app/Lobby";

const player: LobbyPlayer = {
  userId: "user_1",
  playerId: "YJ-204608",
  displayName: "听松",
  elo: 1688,
  ranked: { wins: 18, losses: 7, draws: 1 },
  casual: { wins: 9, losses: 10, draws: 3 },
};

const friend: FriendProfile = {
  userId: "user_2",
  playerId: "YJ-881230",
  displayName: "照夜",
  elo: 1710,
  presence: "online",
};

test("anonymous lobby exposes login, registration and guest entry", () => {
  const html = renderToStaticMarkup(<Lobby viewer={{ status: "anonymous" }} />);
  assert.match(html, /静观全局，落子有声/);
  assert.match(html, />登录</);
  assert.match(html, /注册棋手/);
  assert.match(html, /游客体验单机棋局/);
});

test("unavailable authentication is visibly and accessibly explained", () => {
  const html = renderToStaticMarkup(
    <Lobby
      viewer={{ status: "anonymous" }}
      authAvailability={{
        status: "misconfigured",
        reason: "登录服务尚未完成配置，当前可继续体验单机棋局。",
      }}
      onAuthOpen={() => {
        throw new Error("unavailable authentication must not be delegated");
      }}
    />,
  );
  assert.match(html, /data-auth-status="misconfigured"/);
  assert.equal((html.match(/aria-disabled="true"/gu) ?? []).length, 3);
  assert.match(html, /aria-describedby="[^"]+"/u);
  assert.match(html, /role="status" aria-live="polite"/u);
  assert.match(html, /登录服务尚未完成配置/);
});

test("auth click routing explains unavailable service and delegates ready service", () => {
  let opened: "login" | "register" | null = null;
  let feedback: string | null = null;
  const handlers = {
    open: (mode: "login" | "register") => {
      opened = mode;
    },
    unavailable: (message: string) => {
      feedback = message;
    },
  };

  routeLobbyAuthAttempt(
    { status: "disabled", reason: "在线账号功能正在灰度准备中。" },
    "login",
    handlers,
  );
  assert.equal(opened, null);
  assert.match(feedback ?? "", /服务就绪后开放/);

  feedback = null;
  routeLobbyAuthAttempt({ status: "ready", reason: null }, "register", handlers);
  assert.equal(opened, "register");
  assert.equal(feedback, null);
});

test("ready authentication controls remain enabled for the Clerk path", () => {
  const html = renderToStaticMarkup(
    <Lobby
      viewer={{ status: "anonymous" }}
      authAvailability={{ status: "ready", reason: null }}
      onAuthOpen={() => undefined}
    />,
  );
  assert.match(html, /data-auth-status="ready"/);
  assert.doesNotMatch(html, /aria-disabled="true"/);
  assert.doesNotMatch(html, /online-auth-availability/);
});

test("authenticated lobby renders separate records and all time controls", () => {
  const html = renderToStaticMarkup(
    <Lobby
      viewer={{ status: "authenticated", player }}
      friends={[friend]}
      onlineCount={1268}
    />,
  );
  assert.match(html, /听松/);
  assert.match(html, /YJ-204608/);
  assert.match(html, /1688/);
  assert.match(html, /排位战绩/);
  assert.match(html, /休闲战绩/);
  assert.match(html, /15 秒快棋/);
  assert.match(html, /30 秒从容局/);
  assert.match(html, />15s</);
  assert.match(html, />30s</);
  assert.match(html, />60s</);
  assert.match(html, /棋友雅集/);
  assert.match(html, /邀请照夜对弈/);
});

test("match states expose cancellation and two-player confirmation status", () => {
  const searching = renderToStaticMarkup(
    <Lobby
      viewer={{ status: "authenticated", player }}
      match={{ phase: "searching", mode: "ranked", elapsedSeconds: 12, queuePosition: 3 }}
    />,
  );
  assert.match(searching, /正在寻找排位对弈对手/);
  assert.match(searching, /取消匹配/);

  const confirming = renderToStaticMarkup(
    <Lobby
      viewer={{ status: "authenticated", player }}
      match={{
        phase: "confirming",
        matchId: "match_1",
        mode: "casual",
        secondsRemaining: 8,
        selfConfirmed: true,
        opponentConfirmed: false,
        opponent: friend,
      }}
    />,
  );
  assert.match(confirming, /对手已入席/);
  assert.match(confirming, /已确认，静候对手/);
  assert.match(confirming, /照夜/);
  assert.match(confirming, /等待确认/);
});

test("auth dialog is provider-agnostic and accessible", () => {
  const html = renderToStaticMarkup(
    <AuthModal
      open
      mode="register"
      onModeChange={() => undefined}
      onClose={() => undefined}
    />,
  );
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /创建棋手身份/);
  assert.match(html, /以游客身份体验/);
});

test("online stylesheet includes dynamic viewport, safe area and reduced motion support", () => {
  const css = readFileSync(new URL("../app/online.css", import.meta.url), "utf8");
  assert.match(css, /100dvh/);
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /\.online-friends-panel\.is-open/);
  assert.match(css, /\.online-button\[aria-disabled="true"\]/u);
});
