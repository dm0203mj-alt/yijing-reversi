"use client";

import {
  useEffect,
  useId,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type { OnlineRuntimeStatus } from "../lib/online/config";
import { AuthModal, type AuthCredentials, type AuthMode } from "./AuthModal";

export type LobbyMode = "ranked" | "casual";
export type LobbyPresence = "online" | "playing" | "offline";
export type LobbySection = "play" | "friends";
export type FriendPanelTab = "friends" | "requests" | "search";
export type FriendRoomDurationMs = 15_000 | 30_000 | 60_000;

export interface LobbyAuthAvailability {
  status: OnlineRuntimeStatus;
  reason: string | null;
}

/** @internal Shared by the click handler and its regression tests. */
export function routeLobbyAuthAttempt(
  availability: LobbyAuthAvailability,
  mode: AuthMode,
  handlers: {
    open: (nextMode: AuthMode) => void;
    unavailable: (message: string) => void;
  },
): void {
  if (availability.status === "ready") {
    handlers.open(mode);
    return;
  }
  const reason =
    availability.reason ?? "在线账号服务暂不可用，当前可继续体验单机棋局。";
  handlers.unavailable(`${reason} 登录与注册将在服务就绪后开放。`);
}

export interface ModeStats {
  wins: number;
  losses: number;
  draws: number;
}

export interface LobbyPlayer {
  userId: string;
  playerId: string;
  displayName: string;
  avatarUrl?: string | null;
  elo: number;
  tier?: string;
  ranked: ModeStats;
  casual: ModeStats;
}

export type LobbyViewer =
  | { status: "anonymous" }
  | { status: "authenticated"; player: LobbyPlayer };

export interface FriendProfile {
  userId: string;
  playerId: string;
  displayName: string;
  avatarUrl?: string | null;
  elo?: number;
  presence?: LobbyPresence;
  invitePending?: boolean;
}

export interface FriendRequestItem {
  id: string;
  player: FriendProfile;
  direction?: "incoming" | "outgoing";
}

export interface GameInvite {
  id: string;
  from: FriendProfile;
  turnDurationMs: FriendRoomDurationMs;
}

export type LobbyMatchState =
  | { phase: "idle" }
  | {
      phase: "searching";
      mode: LobbyMode;
      elapsedSeconds: number;
      queuePosition?: number;
      estimatedSeconds?: number;
    }
  | {
      phase: "confirming";
      matchId: string;
      mode: LobbyMode;
      secondsRemaining: number;
      selfConfirmed: boolean;
      opponentConfirmed: boolean;
      opponent?: FriendProfile;
    };

export interface LobbyProps {
  viewer: LobbyViewer;
  match?: LobbyMatchState;
  friends?: readonly FriendProfile[];
  friendRequests?: readonly FriendRequestItem[];
  searchResults?: readonly FriendProfile[];
  invites?: readonly GameInvite[];
  onlineCount?: number;
  activeSection?: LobbySection;
  defaultSection?: LobbySection;
  friendPanelOpen?: boolean;
  friendRoomDurationMs?: FriendRoomDurationMs;
  authBusy?: boolean;
  authError?: string | null;
  authAvailability?: LobbyAuthAvailability;
  socialBusy?: boolean;
  notice?: string | null;
  className?: string;
  onSectionChange?: (section: LobbySection) => void;
  onFriendPanelOpenChange?: (open: boolean) => void;
  onAuthSubmit?: (credentials: AuthCredentials) => void;
  /** When supplied, authentication is delegated to the configured identity provider. */
  onAuthOpen?: (mode: AuthMode) => void;
  onContinueAsGuest?: () => void;
  onLogout?: () => void;
  onStartMatch?: (mode: LobbyMode, turnDurationMs: 15_000 | 30_000) => void;
  onCancelMatch?: () => void;
  onConfirmMatch?: () => void;
  onDeclineMatch?: () => void;
  onFriendRoomDurationChange?: (durationMs: FriendRoomDurationMs) => void;
  onCreateFriendRoom?: (durationMs: FriendRoomDurationMs) => void;
  onJoinFriendRoom?: (roomCode: string) => void;
  onSearchFriends?: (query: string) => void;
  onSendFriendRequest?: (userId: string) => void;
  onAcceptFriendRequest?: (requestId: string) => void;
  onRejectFriendRequest?: (requestId: string) => void;
  onInviteFriend?: (userId: string) => void;
  onAcceptInvite?: (inviteId: string) => void;
  onDeclineInvite?: (inviteId: string) => void;
}

const FRIEND_TABS: readonly FriendPanelTab[] = ["friends", "requests", "search"];
const DURATION_OPTIONS: readonly FriendRoomDurationMs[] = [15_000, 30_000, 60_000];

function gamesPlayed(stats: ModeStats): number {
  return Math.max(0, stats.wins) + Math.max(0, stats.losses) + Math.max(0, stats.draws);
}

function winRate(stats: ModeStats): number {
  const games = gamesPlayed(stats);
  return games === 0 ? 0 : Math.round((Math.max(0, stats.wins) / games) * 100);
}

function tierForElo(elo: number): string {
  if (elo >= 2000) return "宗师";
  if (elo >= 1800) return "弈圣";
  if (elo >= 1600) return "金曜";
  if (elo >= 1400) return "青玉";
  if (elo >= 1200) return "玄铁";
  return "新锐";
}

function initials(name: string): string {
  return Array.from(name.trim()).slice(0, 2).join("") || "弈";
}

function formatDuration(durationMs: number): string {
  return `${Math.round(durationMs / 1000)} 秒`;
}

function modeLabel(mode: LobbyMode): string {
  return mode === "ranked" ? "排位对弈" : "休闲对弈";
}

function presenceLabel(presence: LobbyPresence | undefined): string {
  if (presence === "playing") return "对弈中";
  if (presence === "online") return "在线";
  return "离线";
}

function Avatar({ player, size = "medium" }: { player: FriendProfile; size?: "small" | "medium" | "large" }) {
  return (
    <span
      className={`online-avatar online-avatar-${size}${player.avatarUrl ? " has-image" : ""}`}
      style={player.avatarUrl ? { backgroundImage: `url(${JSON.stringify(player.avatarUrl)})` } : undefined}
      role={player.avatarUrl ? "img" : undefined}
      aria-label={player.avatarUrl ? `${player.displayName}的头像` : undefined}
      aria-hidden={player.avatarUrl ? undefined : true}
    >
      {!player.avatarUrl ? initials(player.displayName) : null}
    </span>
  );
}

function StatCard({ label, stats, tone }: { label: string; stats: ModeStats; tone: "ranked" | "casual" }) {
  const total = gamesPlayed(stats);
  const rate = winRate(stats);
  return (
    <article className={`online-stat-card is-${tone}`} aria-label={`${label}战绩`}>
      <div className="online-stat-heading">
        <span>{label}</span>
        <strong>{rate}%</strong>
      </div>
      <div className="online-rate-track" aria-label={`胜率 ${rate}%`}>
        <span style={{ width: `${rate}%` }} />
      </div>
      <p>
        <b>{stats.wins}</b> 胜 <b>{stats.losses}</b> 负 <b>{stats.draws}</b> 和
        <span>{total} 局</span>
      </p>
    </article>
  );
}

function ProfileHero({ player, onLogout }: { player: LobbyPlayer; onLogout?: () => void }) {
  const avatarPlayer: FriendProfile = player;
  const tier = player.tier ?? tierForElo(player.elo);
  return (
    <section className="online-profile-card" aria-labelledby="online-profile-name">
      <div className="online-profile-glow" aria-hidden="true" />
      <Avatar player={avatarPlayer} size="large" />
      <div className="online-profile-identity">
        <p className="online-kicker">WELCOME BACK</p>
        <div className="online-name-row">
          <h2 id="online-profile-name">{player.displayName}</h2>
          <span className="online-tier-badge">{tier}</span>
        </div>
        <p className="online-player-id">棋手号 {player.playerId}</p>
      </div>
      <div className="online-elo" aria-label={`等级分 ${player.elo}`}>
        <span>ELO</span>
        <strong>{player.elo}</strong>
        <small>{tier}段位</small>
      </div>
      {onLogout ? (
        <button className="online-text-button online-profile-logout" type="button" onClick={onLogout}>
          退出
        </button>
      ) : null}
    </section>
  );
}

function AnonymousWelcome({
  onLogin,
  onRegister,
  onGuest,
  authReady,
  authDescriptionId,
}: {
  onLogin: () => void;
  onRegister: () => void;
  onGuest?: () => void;
  authReady: boolean;
  authDescriptionId?: string;
}) {
  return (
    <section className="online-welcome" aria-labelledby="online-welcome-title">
      <div className="online-welcome-copy">
        <p className="online-kicker">ENTER THE YIJING</p>
        <h2 id="online-welcome-title">静观全局，落子有声</h2>
        <p>
          与旗鼓相当的棋手实时对弈。每一场排位都记录成长，每一次休闲都保留从容。
        </p>
        <div className="online-welcome-actions">
          <button
            className="online-button online-button-primary"
            type="button"
            aria-disabled={!authReady || undefined}
            aria-describedby={!authReady ? authDescriptionId : undefined}
            onClick={onLogin}
          >
            登录
          </button>
          <button
            className="online-button online-button-secondary"
            type="button"
            aria-disabled={!authReady || undefined}
            aria-describedby={!authReady ? authDescriptionId : undefined}
            onClick={onRegister}
          >
            注册棋手
          </button>
          <button className="online-text-button" type="button" onClick={onGuest}>
            游客体验单机棋局
          </button>
        </div>
      </div>
      <div className="online-welcome-orbit" aria-hidden="true">
        <span className="online-orbit-ring" />
        <span className="online-disc online-disc-black" />
        <span className="online-disc online-disc-white" />
        <span className="online-orbit-mark">境</span>
      </div>
      <ul className="online-welcome-features" aria-label="在线功能">
        <li><b>公平匹配</b><span>按 ELO 寻找对手</span></li>
        <li><b>好友约局</b><span>房间码快速入座</span></li>
        <li><b>双端续弈</b><span>登录后同步战绩</span></li>
      </ul>
    </section>
  );
}

function MatchCard({
  mode,
  title,
  subtitle,
  duration,
  stats,
  disabled,
  onStart,
}: {
  mode: LobbyMode;
  title: string;
  subtitle: string;
  duration: 15_000 | 30_000;
  stats: ModeStats;
  disabled: boolean;
  onStart?: (mode: LobbyMode, duration: 15_000 | 30_000) => void;
}) {
  return (
    <article className={`online-match-card is-${mode}`}>
      <div className="online-match-card-top">
        <span className="online-mode-mark" aria-hidden="true">{mode === "ranked" ? "位" : "闲"}</span>
        <div>
          <p className="online-kicker">{mode === "ranked" ? "RANKED" : "CASUAL"}</p>
          <h3>{title}</h3>
        </div>
        <span className="online-duration">{formatDuration(duration)}</span>
      </div>
      <p className="online-match-description">{subtitle}</p>
      <div className="online-card-statline">
        <span>胜率 <b>{winRate(stats)}%</b></span>
        <span>已弈 <b>{gamesPlayed(stats)}</b> 局</span>
      </div>
      <button
        className="online-button online-button-card"
        type="button"
        disabled={disabled}
        onClick={() => onStart?.(mode, duration)}
      >
        {disabled ? "正在匹配" : mode === "ranked" ? "开始排位" : "寻找棋友"}
      </button>
    </article>
  );
}

function FriendRoom({
  duration,
  roomDisabled,
  onDurationChange,
  onCreate,
  onJoin,
}: {
  duration: FriendRoomDurationMs;
  roomDisabled: boolean;
  onDurationChange: (duration: FriendRoomDurationMs) => void;
  onCreate?: (duration: FriendRoomDurationMs) => void;
  onJoin?: (roomCode: string) => void;
}) {
  const [roomCode, setRoomCode] = useState("");
  const normalizedCode = roomCode.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 6);

  const submitJoin = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (normalizedCode.length === 6) onJoin?.(normalizedCode);
  };

  return (
    <section className="online-room-card" aria-labelledby="online-room-title">
      <div className="online-section-heading">
        <div>
          <p className="online-kicker">PRIVATE ROOM</p>
          <h3 id="online-room-title">好友房</h3>
        </div>
        <span>不计段位</span>
      </div>
      <div className="online-duration-picker" role="radiogroup" aria-label="好友房每回合时间">
        {DURATION_OPTIONS.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={duration === option}
            className={duration === option ? "is-active" : undefined}
            disabled={roomDisabled}
            onClick={() => onDurationChange(option)}
          >
            {Math.round(option / 1000)}s
          </button>
        ))}
      </div>
      <button
        className="online-button online-button-secondary online-create-room"
        type="button"
        disabled={roomDisabled}
        onClick={() => onCreate?.(duration)}
      >
        创建房间
      </button>
      <div className="online-room-separator"><span>已有房间码</span></div>
      <form className="online-room-join" onSubmit={submitJoin}>
        <label>
          <span className="online-sr-only">六位房间码</span>
          <input
            type="text"
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            value={normalizedCode}
            maxLength={6}
            placeholder="输入 6 位房间码"
            disabled={roomDisabled}
            aria-describedby="online-room-hint"
            onChange={(event) => setRoomCode(event.target.value)}
          />
        </label>
        <button
          className="online-button online-button-compact"
          type="submit"
          disabled={roomDisabled || normalizedCode.length !== 6}
        >
          加入
        </button>
      </form>
      <p id="online-room-hint" className="online-room-hint">房间码不区分大小写</p>
    </section>
  );
}

function FriendRow({ player, onInvite }: { player: FriendProfile; onInvite?: (userId: string) => void }) {
  const presence = player.presence ?? "offline";
  const unavailable = presence !== "online" || player.invitePending;
  return (
    <li className="online-person-row">
      <div className="online-avatar-wrap">
        <Avatar player={player} />
        <span className={`online-presence is-${presence}`} aria-hidden="true" />
      </div>
      <div className="online-person-copy">
        <strong>{player.displayName}</strong>
        <span>{player.playerId} · {presenceLabel(presence)}</span>
      </div>
      <button
        className="online-mini-button"
        type="button"
        disabled={unavailable}
        aria-label={`邀请${player.displayName}对弈`}
        onClick={() => onInvite?.(player.userId)}
      >
        {player.invitePending ? "已邀" : "邀请"}
      </button>
    </li>
  );
}

function FriendPanel({
  open,
  friends,
  requests,
  results,
  invites,
  busy,
  onClose,
  onSearch,
  onSendRequest,
  onAcceptRequest,
  onRejectRequest,
  onInvite,
  onAcceptInvite,
  onDeclineInvite,
}: {
  open: boolean;
  friends: readonly FriendProfile[];
  requests: readonly FriendRequestItem[];
  results: readonly FriendProfile[];
  invites: readonly GameInvite[];
  busy: boolean;
  onClose: () => void;
  onSearch?: (query: string) => void;
  onSendRequest?: (userId: string) => void;
  onAcceptRequest?: (requestId: string) => void;
  onRejectRequest?: (requestId: string) => void;
  onInvite?: (userId: string) => void;
  onAcceptInvite?: (inviteId: string) => void;
  onDeclineInvite?: (inviteId: string) => void;
}) {
  const titleId = useId();
  const [tab, setTab] = useState<FriendPanelTab>("friends");
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open, onClose]);

  const handleTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = FRIEND_TABS.indexOf(tab);
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? FRIEND_TABS.length - 1
        : (current + (event.key === "ArrowRight" ? 1 : -1) + FRIEND_TABS.length) % FRIEND_TABS.length;
    setTab(FRIEND_TABS[next] ?? "friends");
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = query.trim();
    if (normalized) onSearch?.(normalized);
  };

  const incomingRequests = requests.filter((request) => request.direction !== "outgoing");

  return (
    <aside
      className={`online-friends-panel${open ? " is-open" : ""}`}
      aria-labelledby={titleId}
    >
      <div className="online-friends-handle" aria-hidden="true" />
      <div className="online-friends-header">
        <div>
          <p className="online-kicker">SOCIAL</p>
          <h2 id={titleId}>棋友雅集</h2>
        </div>
        <button className="online-drawer-close" type="button" aria-label="关闭棋友面板" onClick={onClose}>×</button>
      </div>

      {invites.length > 0 ? (
        <section className="online-invites" aria-label="对弈邀请">
          {invites.map((invite) => (
            <article key={invite.id} className="online-invite-card">
              <Avatar player={invite.from} size="small" />
              <div>
                <strong>{invite.from.displayName}</strong>
                <span>邀你进行 {formatDuration(invite.turnDurationMs)} 对弈</span>
              </div>
              <button type="button" disabled={busy} onClick={() => onAcceptInvite?.(invite.id)}>入座</button>
              <button type="button" disabled={busy} aria-label={`谢绝${invite.from.displayName}的邀请`} onClick={() => onDeclineInvite?.(invite.id)}>×</button>
            </article>
          ))}
        </section>
      ) : null}

      <div className="online-friend-tabs" role="tablist" aria-label="棋友功能" onKeyDown={handleTabKey}>
        <button type="button" role="tab" aria-selected={tab === "friends"} tabIndex={tab === "friends" ? 0 : -1} className={tab === "friends" ? "is-active" : undefined} onClick={() => setTab("friends")}>
          好友 <span>{friends.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === "requests"} tabIndex={tab === "requests" ? 0 : -1} className={tab === "requests" ? "is-active" : undefined} onClick={() => setTab("requests")}>
          申请 {incomingRequests.length > 0 ? <b>{incomingRequests.length}</b> : null}
        </button>
        <button type="button" role="tab" aria-selected={tab === "search"} tabIndex={tab === "search" ? 0 : -1} className={tab === "search" ? "is-active" : undefined} onClick={() => setTab("search")}>
          搜索
        </button>
      </div>

      <div className="online-friends-body">
        {tab === "friends" ? (
          <div role="tabpanel" aria-label="好友列表">
            {friends.length ? (
              <ul className="online-person-list">
                {[...friends]
                  .sort((left, right) => {
                    const order: Record<LobbyPresence, number> = { online: 0, playing: 1, offline: 2 };
                    return order[left.presence ?? "offline"] - order[right.presence ?? "offline"];
                  })
                  .map((friend) => <FriendRow key={friend.userId} player={friend} onInvite={onInvite} />)}
              </ul>
            ) : <EmptySocial title="暂无棋友" body="搜索棋手号，邀请第一位棋友入席。" />}
          </div>
        ) : null}

        {tab === "requests" ? (
          <div role="tabpanel" aria-label="好友申请">
            {requests.length ? (
              <ul className="online-request-list">
                {requests.map((request) => (
                  <li key={request.id} className="online-request-row">
                    <Avatar player={request.player} />
                    <div><strong>{request.player.displayName}</strong><span>{request.player.playerId}</span></div>
                    {request.direction === "outgoing" ? (
                      <span className="online-request-pending">等待回应</span>
                    ) : (
                      <div className="online-request-actions">
                        <button type="button" disabled={busy} onClick={() => onAcceptRequest?.(request.id)}>接受</button>
                        <button type="button" disabled={busy} onClick={() => onRejectRequest?.(request.id)}>忽略</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : <EmptySocial title="暂无新申请" body="有缘棋手会在这里与你相逢。" />}
          </div>
        ) : null}

        {tab === "search" ? (
          <div role="tabpanel" aria-label="搜索棋手">
            <form className="online-friend-search" onSubmit={submitSearch}>
              <label>
                <span className="online-sr-only">昵称或棋手号</span>
                <input value={query} maxLength={32} placeholder="昵称或棋手号" onChange={(event) => setQuery(event.target.value)} />
              </label>
              <button type="submit" disabled={busy || !query.trim()}>查找</button>
            </form>
            {results.length ? (
              <ul className="online-person-list online-search-results" aria-label="搜索结果">
                {results.map((player) => (
                  <li key={player.userId} className="online-person-row">
                    <Avatar player={player} />
                    <div className="online-person-copy"><strong>{player.displayName}</strong><span>{player.playerId}{typeof player.elo === "number" ? ` · ELO ${player.elo}` : ""}</span></div>
                    <button className="online-mini-button" type="button" disabled={busy} onClick={() => onSendRequest?.(player.userId)}>添加</button>
                  </li>
                ))}
              </ul>
            ) : <p className="online-search-help">输入完整棋手号可更快找到对方</p>}
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function EmptySocial({ title, body }: { title: string; body: string }) {
  return (
    <div className="online-empty-social">
      <span aria-hidden="true">友</span>
      <strong>{title}</strong>
      <p>{body}</p>
    </div>
  );
}

function MatchOverlay({ match, onCancel, onConfirm, onDecline }: {
  match: Exclude<LobbyMatchState, { phase: "idle" }>;
  onCancel?: () => void;
  onConfirm?: () => void;
  onDecline?: () => void;
}) {
  const titleId = useId();
  const isConfirming = match.phase === "confirming";
  return (
    <div className="online-match-layer" role="presentation">
      <div
        className="online-match-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-live="polite"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          if (match.phase === "searching") onCancel?.();
          else onDecline?.();
        }}
      >
        <div className="online-sheet-handle" aria-hidden="true" />
        {match.phase === "searching" ? (
          <>
            <div className="online-search-orbit" aria-hidden="true"><i /><i /><span>弈</span></div>
            <p className="online-kicker">MATCHING</p>
            <h2 id={titleId}>正在寻找{modeLabel(match.mode)}对手</h2>
            <p className="online-match-subtitle">弈境正在衡量段位与等待时间</p>
            <div className="online-search-metrics">
              <span><small>已等待</small><b>{match.elapsedSeconds}s</b></span>
              {typeof match.queuePosition === "number" ? <span><small>队列位置</small><b>{match.queuePosition}</b></span> : null}
              {typeof match.estimatedSeconds === "number" ? <span><small>预计</small><b>≈{match.estimatedSeconds}s</b></span> : null}
            </div>
            <button className="online-button online-button-quiet online-cancel-match" type="button" autoFocus onClick={onCancel}>取消匹配</button>
          </>
        ) : (
          <>
            <div className="online-found-mark" aria-hidden="true">合</div>
            <p className="online-kicker">MATCH FOUND</p>
            <h2 id={titleId}>对手已入席</h2>
            <p className="online-confirm-clock"><b>{match.secondsRemaining}</b><span>秒内确认</span></p>
            <div className="online-confirm-players" aria-label="双方确认状态">
              <div className={match.selfConfirmed ? "is-confirmed" : undefined}>
                <span className="online-confirm-avatar">我</span>
                <strong>你</strong>
                <small>{match.selfConfirmed ? "已确认" : "等待确认"}</small>
              </div>
              <span className="online-versus">VS</span>
              <div className={match.opponentConfirmed ? "is-confirmed" : undefined}>
                {match.opponent ? <Avatar player={match.opponent} size="large" /> : <span className="online-confirm-avatar">?</span>}
                <strong>{match.opponent?.displayName ?? "对手"}</strong>
                <small>{match.opponentConfirmed ? "已确认" : "等待确认"}</small>
              </div>
            </div>
            <button className="online-button online-button-primary online-confirm-button" type="button" autoFocus disabled={match.selfConfirmed} onClick={onConfirm}>
              {match.selfConfirmed ? "已确认，静候对手" : "确认入席"}
            </button>
            <button className="online-text-button online-decline-match" type="button" onClick={onDecline}>放弃本局</button>
          </>
        )}
        <span className="online-sr-only">{isConfirming && match.selfConfirmed && match.opponentConfirmed ? "双方已确认" : ""}</span>
      </div>
    </div>
  );
}

export function Lobby({
  viewer,
  match = { phase: "idle" },
  friends = [],
  friendRequests = [],
  searchResults = [],
  invites = [],
  onlineCount,
  activeSection,
  defaultSection = "play",
  friendPanelOpen,
  friendRoomDurationMs,
  authBusy = false,
  authError,
  authAvailability = { status: "ready", reason: null },
  socialBusy = false,
  notice,
  className,
  onSectionChange,
  onFriendPanelOpenChange,
  onAuthSubmit,
  onAuthOpen,
  onContinueAsGuest,
  onLogout,
  onStartMatch,
  onCancelMatch,
  onConfirmMatch,
  onDeclineMatch,
  onFriendRoomDurationChange,
  onCreateFriendRoom,
  onJoinFriendRoom,
  onSearchFriends,
  onSendFriendRequest,
  onAcceptFriendRequest,
  onRejectFriendRequest,
  onInviteFriend,
  onAcceptInvite,
  onDeclineInvite,
}: LobbyProps) {
  const [internalSection, setInternalSection] = useState<LobbySection>(defaultSection);
  const [internalPanelOpen, setInternalPanelOpen] = useState(false);
  const [internalDuration, setInternalDuration] = useState<FriendRoomDurationMs>(30_000);
  const [authMode, setAuthMode] = useState<AuthMode>("login");
  const [authOpen, setAuthOpen] = useState(false);
  const [authFeedback, setAuthFeedback] = useState<string | null>(null);
  const authDescriptionId = useId();
  const section = activeSection ?? internalSection;
  const panelOpen = friendPanelOpen ?? internalPanelOpen;
  const roomDuration = friendRoomDurationMs ?? internalDuration;
  const authenticated = viewer.status === "authenticated";
  const authReady = authAvailability.status === "ready";
  const authUnavailableReason =
    authAvailability.reason ?? "在线账号服务暂不可用，当前可继续体验单机棋局。";

  const setSection = (next: LobbySection) => {
    setInternalSection(next);
    onSectionChange?.(next);
    if (next === "friends") setPanelOpen(true);
  };

  const setPanelOpen = (next: boolean) => {
    setInternalPanelOpen(next);
    onFriendPanelOpenChange?.(next);
  };

  const setRoomDuration = (next: FriendRoomDurationMs) => {
    setInternalDuration(next);
    onFriendRoomDurationChange?.(next);
  };

  const openAuth = (mode: AuthMode) => {
    routeLobbyAuthAttempt(authAvailability, mode, {
      open: (nextMode) => {
        setAuthFeedback(null);
        if (onAuthOpen) {
          onAuthOpen(nextMode);
          return;
        }
        setAuthMode(nextMode);
        setAuthOpen(true);
      },
      unavailable: setAuthFeedback,
    });
  };

  return (
    <div
      className={`online-root${className ? ` ${className}` : ""}`}
      data-auth-status={authAvailability.status}
    >
      <div className="online-ambient" aria-hidden="true"><i /><i /><i /></div>
      <header className="online-header">
        <a className="online-brand" href="#online-main" aria-label="弈境黑白首页">
          <span className="online-brand-seal" aria-hidden="true">弈</span>
          <span><b>弈境·黑白</b><small>高级智能黑白棋</small></span>
        </a>
        <div className="online-header-status">
          {typeof onlineCount === "number" ? <span className="online-live-count"><i />{onlineCount.toLocaleString("zh-CN")} 人在线</span> : null}
          {authenticated ? (
            <>
              {onContinueAsGuest ? (
                <button className="online-text-button online-local-entry" type="button" onClick={onContinueAsGuest}>单机对弈</button>
              ) : null}
              <button className="online-header-player" type="button" onClick={() => setPanelOpen(true)} aria-label="打开棋友面板">
                <Avatar player={viewer.player} size="small" />
                <span><b>{viewer.player.displayName}</b><small>{viewer.player.tier ?? tierForElo(viewer.player.elo)} · {viewer.player.elo}</small></span>
              </button>
            </>
          ) : (
            <button
              className="online-button online-button-compact"
              type="button"
              aria-disabled={!authReady || undefined}
              aria-describedby={!authReady ? authDescriptionId : undefined}
              onClick={() => openAuth("login")}
            >
              登录
            </button>
          )}
        </div>
      </header>

      <div className={`online-layout${authenticated ? " is-authenticated" : ""}`}>
        <main id="online-main" className="online-main" tabIndex={-1}>
          {!authenticated ? (
            <AnonymousWelcome
              onLogin={() => openAuth("login")}
              onRegister={() => openAuth("register")}
              onGuest={onContinueAsGuest}
              authReady={authReady}
              authDescriptionId={!authReady ? authDescriptionId : undefined}
            />
          ) : (
            <>
              <ProfileHero player={viewer.player} onLogout={onLogout} />
              <div className="online-mobile-section-tabs" role="tablist" aria-label="大厅分区">
                <button type="button" role="tab" aria-selected={section === "play"} className={section === "play" ? "is-active" : undefined} onClick={() => setSection("play")}>对弈</button>
                <button type="button" role="tab" aria-selected={section === "friends"} className={section === "friends" ? "is-active" : undefined} onClick={() => setSection("friends")}>
                  棋友{friendRequests.length > 0 ? <b>{friendRequests.length}</b> : null}
                </button>
              </div>
              <section className="online-stats" aria-label="对局战绩">
                <StatCard label="排位战绩" stats={viewer.player.ranked} tone="ranked" />
                <StatCard label="休闲战绩" stats={viewer.player.casual} tone="casual" />
              </section>
              <section className="online-play-grid" aria-labelledby="online-play-title">
                <div className="online-play-heading">
                  <div><p className="online-kicker">CHOOSE YOUR TABLE</p><h2 id="online-play-title">择席对弈</h2></div>
                  <p>与实力相近的棋手相逢</p>
                </div>
                <div className="online-match-cards">
                  <MatchCard mode="ranked" title="排位对弈" subtitle="15 秒快棋 · 胜负计入 ELO" duration={15_000} stats={viewer.player.ranked} disabled={match.phase !== "idle"} onStart={onStartMatch} />
                  <MatchCard mode="casual" title="休闲对弈" subtitle="30 秒从容局 · 不影响段位" duration={30_000} stats={viewer.player.casual} disabled={match.phase !== "idle"} onStart={onStartMatch} />
                </div>
              </section>
              <FriendRoom duration={roomDuration} roomDisabled={match.phase !== "idle"} onDurationChange={setRoomDuration} onCreate={onCreateFriendRoom} onJoin={onJoinFriendRoom} />
            </>
          )}
        </main>

        {authenticated ? (
          <>
            <button className={`online-drawer-scrim${panelOpen ? " is-open" : ""}`} type="button" aria-label="关闭棋友面板" tabIndex={panelOpen ? 0 : -1} onClick={() => setPanelOpen(false)} />
            <FriendPanel
              open={panelOpen}
              friends={friends}
              requests={friendRequests}
              results={searchResults}
              invites={invites}
              busy={socialBusy}
              onClose={() => setPanelOpen(false)}
              onSearch={onSearchFriends}
              onSendRequest={onSendFriendRequest}
              onAcceptRequest={onAcceptFriendRequest}
              onRejectRequest={onRejectFriendRequest}
              onInvite={onInviteFriend}
              onAcceptInvite={onAcceptInvite}
              onDeclineInvite={onDeclineInvite}
            />
          </>
        ) : null}
      </div>

      {authenticated ? (
        <nav className={`online-mobile-nav${onContinueAsGuest ? " has-local" : ""}`} aria-label="大厅导航">
          <button type="button" aria-current={section === "play" ? "page" : undefined} className={section === "play" ? "is-active" : undefined} onClick={() => setSection("play")}><span aria-hidden="true">弈</span>对弈</button>
          <button type="button" aria-current={section === "friends" ? "page" : undefined} className={section === "friends" ? "is-active" : undefined} onClick={() => setSection("friends")}><span aria-hidden="true">友</span>棋友{friendRequests.length > 0 ? <b>{friendRequests.length}</b> : null}</button>
          {onContinueAsGuest ? <button type="button" onClick={onContinueAsGuest}><span aria-hidden="true">机</span>单机</button> : null}
        </nav>
      ) : null}

      {!authenticated && !authReady ? (
        <p
          id={authDescriptionId}
          className="online-notice online-auth-availability"
          role="status"
          aria-live="polite"
        >
          {authFeedback ?? authUnavailableReason}
        </p>
      ) : notice ? <div className="online-notice" role="status">{notice}</div> : null}
      {match.phase !== "idle" ? <MatchOverlay match={match} onCancel={onCancelMatch} onConfirm={onConfirmMatch} onDecline={onDeclineMatch} /> : null}
      <AuthModal
        open={authOpen}
        mode={authMode}
        busy={authBusy}
        error={authError}
        onModeChange={setAuthMode}
        onSubmit={onAuthSubmit}
        onGuest={() => {
          setAuthOpen(false);
          onContinueAsGuest?.();
        }}
        onClose={() => setAuthOpen(false)}
      />
    </div>
  );
}
