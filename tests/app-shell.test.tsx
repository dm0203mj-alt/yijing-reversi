import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AppShell } from "../app/AppShell";
import { GameView } from "../app/GameView";
import { getOnlineRuntimeConfig } from "../lib/online/config";
import { createInitialGameState, getLegalMoves } from "../lib/reversi/engine";

test("the production-safe default renders the lobby with a guest path", () => {
  const html = renderToStaticMarkup(<AppShell />);
  assert.match(html, /弈境·黑白/);
  assert.match(html, /游客体验单机棋局/);
  assert.match(html, /灰度准备中/);
  assert.match(html, /data-auth-status="disabled"/);
  assert.match(html, /aria-disabled="true"/);
});

test("online runtime config distinguishes disabled, incomplete and ready states", () => {
  const disabled = getOnlineRuntimeConfig({
    VITE_ONLINE_ENABLED: "false",
    VITE_ONLINE_API_URL: "https://online.example.test",
    VITE_CLERK_PUBLISHABLE_KEY: "pk_test_configured_key_value",
  });
  assert.equal(disabled.status, "disabled");
  assert.equal(disabled.configured, false);
  assert.match(disabled.reason ?? "", /灰度准备中/);

  const missingApi = getOnlineRuntimeConfig({
    VITE_ONLINE_ENABLED: "true",
    VITE_CLERK_PUBLISHABLE_KEY: "pk_test_configured_key_value",
  });
  assert.equal(missingApi.status, "misconfigured");
  assert.match(missingApi.reason ?? "", /服务地址/);

  const missingClerk = getOnlineRuntimeConfig({
    VITE_ONLINE_ENABLED: "true",
    VITE_ONLINE_API_URL: "https://online.example.test",
  });
  assert.equal(missingClerk.status, "misconfigured");
  assert.match(missingClerk.reason ?? "", /登录服务/);

  for (const invalidKey of ["arbitrary-text", "pk_test_replace_me", "pk_live_your_clerk_key"]) {
    const invalidClerk = getOnlineRuntimeConfig({
      VITE_ONLINE_ENABLED: "true",
      VITE_ONLINE_API_URL: "https://online.example.test",
      VITE_CLERK_PUBLISHABLE_KEY: invalidKey,
    });
    assert.equal(invalidClerk.status, "misconfigured");
    assert.match(invalidClerk.reason ?? "", /登录服务/);
  }

  const ready = getOnlineRuntimeConfig({
    VITE_ONLINE_ENABLED: "true",
    VITE_ONLINE_API_URL: "https://online.example.test/",
    VITE_CLERK_PUBLISHABLE_KEY: "pk_test_configured_key_value",
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.configured, true);
  assert.equal(ready.reason, null);
  assert.equal(ready.apiUrl, "https://online.example.test");

  for (const unsafeApiUrl of [
    "https://online.example.test/api",
    "https://user:password@online.example.test",
    "https://online.example.test?token=public",
  ]) {
    assert.equal(
      getOnlineRuntimeConfig({
        VITE_ONLINE_ENABLED: "true",
        VITE_ONLINE_API_URL: unsafeApiUrl,
        VITE_CLERK_PUBLISHABLE_KEY: "pk_test_configured_key_value",
      }).status,
      "misconfigured",
    );
  }
});

test("AppShell does not bind disabled authentication to a silent no-op", () => {
  const source = readFileSync(new URL("../app/AppShell.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /onAuthOpen=\{\(\) => undefined\}/u);
  assert.match(source, /authAvailability=\{\{ status: config\.status, reason: config\.reason \}\}/u);
});

test("the shared game view renders the legal initial board without owning rules", () => {
  const game = createInitialGameState();
  const legalMoves = getLegalMoves(game);
  const html = renderToStaticMarkup(
    <GameView position={game} legalMoves={legalMoves} onMove={() => undefined} />,
  );
  assert.match(html, /data-testid="reversi-board"/);
  assert.equal((html.match(/class="disc /g) ?? []).length, 4);
  assert.equal((html.match(/board-cell legal/g) ?? []).length, 4);
});
