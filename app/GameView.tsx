"use client";

import { useMemo, useRef, useState, type KeyboardEvent } from "react";

import { getDiscAt, indexToNotation } from "../lib/reversi/engine";
import type { Player } from "../lib/reversi/types";

const PLAYER_LABELS: Record<Player, string> = { black: "黑", white: "白" };

export interface GameViewProps {
  position: { black: bigint; white: bigint };
  legalMoves?: readonly number[];
  onMove?: (index: number) => void;
  flipCount?: (index: number) => number;
  hintMove?: number | null;
  lastMove?: number | null;
  pendingMove?: number | null;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
}

/** Shared board presentation. Local and online controllers supply different authorities. */
export function GameView({
  position,
  legalMoves = [],
  onMove,
  flipCount,
  hintMove = null,
  lastMove = null,
  pendingMove = null,
  disabled = false,
  ariaLabel = "8 乘 8 黑白棋盘",
  testId = "reversi-board",
}: GameViewProps) {
  const legalSet = useMemo(() => new Set(legalMoves), [legalMoves]);
  const initialFocus = legalMoves[0] ?? 19;
  const [focusedCell, setFocusedCell] = useState(initialFocus);
  const cellRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const tabStop = legalSet.has(focusedCell)
    ? focusedCell
    : (legalMoves[0] ?? focusedCell);

  const activate = (index: number) => {
    setFocusedCell(index);
    if (!disabled && legalSet.has(index)) onMove?.(index);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const row = Math.floor(index / 8);
    const col = index % 8;
    let target = index;
    if (event.key === "ArrowUp") target = Math.max(0, row - 1) * 8 + col;
    else if (event.key === "ArrowDown") target = Math.min(7, row + 1) * 8 + col;
    else if (event.key === "ArrowLeft") target = row * 8 + Math.max(0, col - 1);
    else if (event.key === "ArrowRight") target = row * 8 + Math.min(7, col + 1);
    else if (event.key === "Home") target = row * 8;
    else if (event.key === "End") target = row * 8 + 7;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate(index);
      return;
    } else return;
    event.preventDefault();
    setFocusedCell(target);
    cellRefs.current[target]?.focus();
  };

  return (
    <div className="board-frame">
      <div className="board-grid" role="grid" aria-label={ariaLabel} data-testid={testId}>
        {Array.from({ length: 64 }, (_, index) => {
          const disc = getDiscAt(position, index);
          const legal = !disabled && legalSet.has(index);
          const flips = legal && flipCount ? flipCount(index) : null;
          const notation = indexToNotation(index);
          const ariaCellLabel = disc
            ? `${notation}，${PLAYER_LABELS[disc]}棋`
            : legal
              ? flips === null
                ? `${notation}，可落子`
                : `${notation}，可落子，将翻转 ${flips} 枚棋子`
              : `${notation}，空位`;
          return (
            <button
              key={index}
              ref={(node) => { cellRefs.current[index] = node; }}
              type="button"
              role="gridcell"
              tabIndex={tabStop === index ? 0 : -1}
              className={`board-cell${legal ? " legal" : ""}${hintMove === index ? " hinted" : ""}${lastMove === index ? " last-move" : ""}${pendingMove === index ? " pending-move" : ""}`}
              aria-label={ariaCellLabel}
              aria-disabled={!legal}
              data-testid={`board-cell-${index}`}
              onFocus={() => setFocusedCell(index)}
              onClick={() => activate(index)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {disc && <span key={`${index}-${disc}`} className={`disc ${disc}`} aria-hidden="true" />}
              {pendingMove === index && !disc && <span className="pending-stone" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
