"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";

import type { OnlineGameControllerRenderProps } from "./OnlineGameController";
import { GameView } from "./GameView";

export interface OnlineChatItem {
  id: string;
  userId: string;
  text: string;
  createdAt: number;
  kind: "text" | "emote";
}

export interface OnlineGameViewProps {
  controller: OnlineGameControllerRenderProps;
  currentUserId: string;
  chatItems: readonly OnlineChatItem[];
  onLeave: () => void;
  onReport: (playerId: string) => void;
  onBlock: (playerId: string) => void;
}

const CONNECTION_LABELS: Record<OnlineGameControllerRenderProps["connectionState"], string> = {
  idle: "尚未连接",
  ticketing: "正在验证身份…",
  connecting: "正在进入棋局…",
  connected: "连接稳定",
  reconnecting: "正在恢复棋局…",
  offline: "网络已断开",
  failed: "连接失败",
};

function resultLabel(
  result: NonNullable<OnlineGameControllerRenderProps["gameSnapshot"]>["result"],
  currentUserId: string,
): string {
  if (!result) return "对局结束";
  if (result.winner === "draw") return "和局 · 棋逢对手";
  return result.winnerUserId === currentUserId ? "胜局 · 落子有声" : "惜败 · 再弈一局";
}

export function OnlineGameView({
  controller,
  currentUserId,
  chatItems,
  onLeave,
  onReport,
  onBlock,
}: OnlineGameViewProps) {
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [chatText, setChatText] = useState("");
  const snapshot = controller.gameSnapshot;

  useEffect(() => {
    if (!snapshot?.deadlineAt || snapshot.status === "finished") return;
    const timer = window.setInterval(() => setClockNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [snapshot?.deadlineAt, snapshot?.status]);

  const view = useMemo(() => {
    if (!snapshot) return null;
    const color = snapshot.players.black.userId === currentUserId ? "black" : "white";
    const opponent = color === "black" ? snapshot.players.white : snapshot.players.black;
    const self = color === "black" ? snapshot.players.black : snapshot.players.white;
    const active = snapshot.turn === color;
    return { color, opponent, self, active } as const;
  }, [currentUserId, snapshot]);

  const remainingSeconds = snapshot?.deadlineAt
    ? Math.max(0, Math.ceil((snapshot.deadlineAt - (clockNow + controller.serverTimeOffsetMs)) / 1_000))
    : null;

  const submitChat = (event: FormEvent) => {
    event.preventDefault();
    const text = chatText.trim();
    if (!text) return;
    try {
      controller.sendChat(text);
      setChatText("");
    } catch {
      // The connection banner already exposes the transport failure.
    }
  };

  if (!snapshot || !view) {
    return (
      <main className="online-game-root game-root">
        <section className="online-wait-card glass-panel" role="status" aria-live="polite">
          <span className="thinking-dot" aria-hidden="true" />
          <p>{CONNECTION_LABELS[controller.connectionState]}</p>
          {controller.lastError && <small>{controller.lastError.message}</small>}
          <button type="button" className="ghost-button" onClick={controller.connect}>重新连接</button>
          <button type="button" className="ghost-button" onClick={onLeave}>返回大厅</button>
        </section>
      </main>
    );
  }

  const canMove =
    snapshot.status === "playing" &&
    view.active &&
    controller.connectionState === "connected" &&
    controller.pendingMove === null;
  const opponentStatus = view.opponent.connected ? "在线" : "断线重连中";

  return (
    <main className="online-game-root game-root">
      <header className="game-header online-game-header">
        <div className="brand">
          <span className="brand-seal" aria-hidden="true">弈</span>
          <div className="brand-copy">
            <h1>弈境·黑白</h1>
            <p>{snapshot.mode === "ranked" ? "排位对局" : snapshot.mode === "casual" ? "休闲对局" : "好友雅局"}</p>
          </div>
        </div>
        <div className={`connection-pill ${controller.connectionState}`} role="status">
          <span aria-hidden="true" />
          {CONNECTION_LABELS[controller.connectionState]}
          {controller.latencyMs !== null && ` · ${controller.latencyMs}ms`}
        </div>
      </header>

      <div className="online-game-layout">
        <aside className="online-player-panel glass-panel" aria-label="双方信息">
          {[snapshot.players.black, snapshot.players.white].map((player) => (
            <article
              key={player.userId}
              className={`online-player-card${snapshot.turn === player.color ? " active" : ""}`}
            >
              <div
                className={`avatar-medallion ${player.color}`}
                style={player.avatarUrl ? { backgroundImage: `url(${JSON.stringify(player.avatarUrl)})` } : undefined}
                aria-hidden="true"
              >
                {player.avatarUrl ? null : player.displayName.slice(0, 1)}
              </div>
              <div>
                <strong>{player.userId === currentUserId ? `${player.displayName}（你）` : player.displayName}</strong>
                <span>{player.color === "black" ? "执黑 · 先行" : "执白 · 后手"}</span>
                <small>{player.connected ? "在线" : "暂时离线"}{player.pingMs !== null ? ` · ${player.pingMs}ms` : ""}</small>
              </div>
              <b>{player.color === "black" ? snapshot.score.black : snapshot.score.white}</b>
            </article>
          ))}

          <div className="online-rule-card">
            <span>每步</span>
            <strong>{snapshot.turnDurationMs / 1_000} 秒</strong>
            <small>前两次超时由服务器代下，第三次判负</small>
          </div>

          <div className="online-danger-actions">
            <button type="button" className="ghost-button" onClick={() => onReport(view.opponent.playerId)}>举报</button>
            <button type="button" className="ghost-button" onClick={() => onBlock(view.opponent.playerId)}>屏蔽</button>
          </div>
        </aside>

        <section className="arena online-arena" aria-label="在线黑白棋对局">
          <div className="match-strip">
            <div className="match-player">
              <span className="mini-disc black" aria-hidden="true" />
              <div><strong>{snapshot.players.black.displayName}</strong><small>{snapshot.players.black.connected ? "在线" : "重连中"}</small></div>
            </div>
            <div className={`timer-orb${remainingSeconds !== null && remainingSeconds <= 5 ? " low" : ""}`} aria-label={remainingSeconds === null ? "等待开始" : `本回合剩余 ${remainingSeconds} 秒`}>
              {remainingSeconds ?? "候"}
            </div>
            <div className="match-player right">
              <span className="mini-disc white" aria-hidden="true" />
              <div><strong>{snapshot.players.white.displayName}</strong><small>{snapshot.players.white.connected ? "在线" : "重连中"}</small></div>
            </div>
          </div>

          <GameView
            position={{ black: BigInt(snapshot.blackMask), white: BigInt(snapshot.whiteMask) }}
            legalMoves={canMove ? snapshot.legalMoves : []}
            onMove={(index) => controller.submitMove(index)}
            lastMove={snapshot.moveLog.at(-1)?.index ?? null}
            pendingMove={controller.pendingMove?.index ?? null}
            disabled={!canMove}
            ariaLabel="服务器权威在线黑白棋盘"
          />

          <div className="turn-banner" role="status" aria-live="polite">
            {snapshot.status === "awaiting-confirmation"
              ? "对手已就位，请在 10 秒内确认"
              : snapshot.status === "finished"
                ? resultLabel(snapshot.result, currentUserId)
                : controller.pendingMove
                  ? "落子已提交，等待服务器确认…"
                  : view.active
                    ? "轮到你落子"
                    : `等待 ${view.opponent.displayName} 落子 · ${opponentStatus}`}
          </div>

          <div className="online-game-actions">
            {snapshot.status === "awaiting-confirmation" && (
              <button type="button" className="primary-button" onClick={controller.confirmMatch}>确认参赛</button>
            )}
            {snapshot.status === "playing" && (
              <button type="button" className="ghost-button danger" onClick={controller.resignMatch}>认输</button>
            )}
            {(snapshot.status === "finished" || snapshot.status === "cancelled") && (
              <button type="button" className="primary-button" onClick={onLeave}>返回大厅</button>
            )}
          </div>
        </section>

        <aside className="online-chat-panel glass-panel" aria-label="对局交流">
          <div className="online-chat-heading">
            <div><strong>雅谈</strong><small>文字保留 7 天</small></div>
            <span>{view.opponent.connected ? "对手在线" : "对手重连中"}</span>
          </div>
          <div className="online-chat-log" aria-live="polite">
            {chatItems.length === 0 && <p>落子无声，亦可道一声“好棋”。</p>}
            {chatItems.map((item) => (
              <div key={item.id} className={item.userId === currentUserId ? "mine" : "theirs"}>
                <span>{item.kind === "emote" ? "表情" : item.userId === currentUserId ? "你" : view.opponent.displayName}</span>
                <p>{item.text}</p>
              </div>
            ))}
          </div>
          <div className="emote-row" aria-label="快捷表情">
            {["妙", "稳", "思", "承让", "好棋", "再来一局"].map((emote) => (
              <button key={emote} type="button" onClick={() => controller.sendEmote(emote)}>{emote}</button>
            ))}
          </div>
          <form className="online-chat-form" onSubmit={submitChat}>
            <label className="sr-only" htmlFor="online-chat-input">发送对局消息</label>
            <input
              id="online-chat-input"
              value={chatText}
              maxLength={80}
              placeholder="说一句好棋…"
              onChange={(event) => setChatText(event.target.value)}
            />
            <button type="submit" disabled={!chatText.trim()}>发送</button>
          </form>
        </aside>
      </div>
    </main>
  );
}
