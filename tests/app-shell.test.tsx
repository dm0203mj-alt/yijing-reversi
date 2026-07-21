import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AppShell } from "../app/AppShell";
import { GameView } from "../app/GameView";
import { createInitialGameState, getLegalMoves } from "../lib/reversi/engine";

test("the production-safe default renders the lobby with a guest path", () => {
  const html = renderToStaticMarkup(<AppShell />);
  assert.match(html, /弈境·黑白/);
  assert.match(html, /游客体验单机棋局/);
  assert.match(html, /灰度准备中/);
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
