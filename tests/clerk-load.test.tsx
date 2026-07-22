import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ClerkUnavailableLobby } from "../app/ClerkGate";
import {
  CLERK_LOAD_TIMEOUT_MS,
  guardClerkInitialization,
} from "../lib/online/clerk-load";

function renderGuestFallback(reason: string): string {
  return renderToStaticMarkup(
    <ClerkUnavailableLobby reason={reason} onOpenLocal={() => undefined} />,
  );
}

test("a successful Clerk load completes without degrading the lobby", async () => {
  let cleared = false;
  const result = await guardClerkInitialization(
    async () => undefined,
    {
      scheduleTimeout: () => 1,
      clearScheduledTimeout: () => {
        cleared = true;
      },
    },
  );

  assert.deepEqual(result, { status: "ready", reason: null });
  assert.equal(cleared, true);
});

test("a thrown Clerk load error resolves to the offline guest lobby", async () => {
  const result = await guardClerkInitialization(() => {
    throw new Error("sensitive SDK detail");
  });

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.cause, "error");
  assert.doesNotMatch(result.reason, /sensitive SDK detail/u);

  const html = renderGuestFallback(result.reason);
  assert.match(html, /data-auth-status="misconfigured"/u);
  assert.match(html, /游客体验单机棋局/u);
  assert.match(html, /登录服务加载失败/u);
});

test("the three-second hard timeout resolves to the offline guest lobby", async () => {
  let fireTimeout: (() => void) | undefined;
  let scheduledDelay = 0;
  let cleared = false;
  const resultPromise = guardClerkInitialization(
    () => new Promise<void>(() => undefined),
    {
      scheduleTimeout: (callback, delayMs) => {
        fireTimeout = callback;
        scheduledDelay = delayMs;
        return 1;
      },
      clearScheduledTimeout: () => {
        cleared = true;
      },
    },
  );

  assert.equal(scheduledDelay, CLERK_LOAD_TIMEOUT_MS);
  assert.ok(fireTimeout);
  fireTimeout();
  const result = await resultPromise;

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.cause, "timeout");
  assert.equal(cleared, true);

  const html = renderGuestFallback(result.reason);
  assert.match(html, /data-auth-status="misconfigured"/u);
  assert.match(html, /游客体验单机棋局/u);
  assert.match(html, /登录服务加载超时/u);
});

test("ClerkGate uses the publishable key without a custom Clerk JS URL", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../app/ClerkGate.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /clerkJSUrl|__internal_clerkJSUrl|proxyUrl=|domain=/u);
  assert.match(source, /<ClerkProvider publishableKey=\{config\.clerkPublishableKey\}/u);
});
