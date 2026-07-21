"use client";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { installAudioLifecycle } from "../lib/reversi/audio";
import {
  OnlineApiClient,
  OnlineApiError,
} from "../lib/online/api-client";
import { getOnlineRuntimeConfig, type OnlineRuntimeConfig } from "../lib/online/config";
import { OnlineSocketClient } from "../lib/online/socket-client";
import type { OnlineQueueMode, ServerEvent } from "../lib/online/types";
import { Lobby, type FriendProfile, type FriendRequestItem, type FriendRoomDurationMs, type GameInvite, type LobbyMatchState, type LobbyPlayer } from "./Lobby";
import { LocalGameController } from "./LocalGameController";
import { OnlineGameController } from "./OnlineGameController";
import { OnlineGameView, type OnlineChatItem } from "./OnlineGameView";

type AppSurface = "lobby" | "local";
const ClerkGate = lazy(() => import("./ClerkGate"));

interface ApiModeStats {
  mode: OnlineQueueMode;
  rating: number;
  peakRating: number;
  wins: number;
  losses: number;
  draws: number;
  completedGames: number;
  winRate: number | null;
}

interface ApiProfile {
  userId: string;
  playerId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  emailRecoveryEnabled: boolean;
  ranked: ApiModeStats;
  casual: ApiModeStats;
}

interface ApiPublicPlayer {
  playerId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  rating: number;
}

interface ApiFriendRequest {
  id: string;
  direction: "incoming" | "outgoing";
  player: ApiPublicPlayer;
}

interface ApiFriendship {
  id: string;
  player: ApiPublicPlayer;
}

interface FriendRoomResponse {
  roomCode: string;
  expiresAt: number;
  turnDurationMs: FriendRoomDurationMs;
}

interface JoinedRoomResponse {
  matchId: string;
  color: "black" | "white";
}

function tierForElo(elo: number): string {
  if (elo >= 2200) return "宗师";
  if (elo >= 1900) return "大师";
  if (elo >= 1600) return "高手";
  if (elo >= 1300) return "入门";
  return "至初";
}

function lobbyPlayer(profile: ApiProfile): LobbyPlayer {
  return {
    userId: profile.userId,
    playerId: profile.playerId,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    elo: profile.ranked.rating,
    tier: tierForElo(profile.ranked.rating),
    ranked: profile.ranked,
    casual: profile.casual,
  };
}

function friendProfile(
  player: ApiPublicPlayer,
  presence: FriendProfile["presence"] = "offline",
): FriendProfile {
  return {
    // Public APIs intentionally expose the immutable playerId, not Clerk user IDs.
    userId: player.playerId,
    playerId: player.playerId,
    displayName: player.displayName,
    avatarUrl: player.avatarUrl,
    elo: player.rating,
    presence,
  };
}

function errorText(error: unknown): string {
  if (error instanceof OnlineApiError) {
    if (error.code === "network_error") return "暂时无法连接在线服务，请检查网络后重试。";
    if (error.code === "origin_not_allowed") return "当前网页地址未获在线服务授权。";
    if (error.code === "not_authenticated") return "登录已失效，请重新登录。";
    return error.message || "在线服务暂时不可用。";
  }
  return error instanceof Error ? error.message : "操作未完成，请稍后重试。";
}

function replaceOnlineQuery(kind: "match" | "room" | null, value?: string): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("match");
  url.searchParams.delete("room");
  if (kind && value) url.searchParams.set(kind, value);
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

export function AppShell() {
  const config = useMemo(() => getOnlineRuntimeConfig(), []);
  const [surface, setSurface] = useState<AppSurface>("lobby");

  useEffect(() => installAudioLifecycle(), []);

  if (surface === "local") {
    return (
      <div className="app-local-surface">
        <button className="app-back-lobby" type="button" onClick={() => setSurface("lobby")}>
          <span aria-hidden="true">‹</span> 返回大厅
        </button>
        <LocalGameController />
      </div>
    );
  }

  if (!config.configured) {
    return (
      <Lobby
        viewer={{ status: "anonymous" }}
        notice={config.enabled ? "在线服务尚未完成配置，单机功能仍可正常使用。" : "在线功能正在灰度准备中，当前可体验完整单机模式。"}
        onAuthOpen={() => undefined}
        onContinueAsGuest={() => setSurface("local")}
      />
    );
  }

  return (
    <Suspense
      fallback={(
        <div className="online-root online-auth-loading" role="status">
          <span className="online-brand-seal" aria-hidden="true">弈</span>
          <p>正在载入在线大厅…</p>
        </div>
      )}
    >
      <ClerkGate config={config} onOpenLocal={() => setSurface("local")}>
        {({ apiClient, currentUserId, health, onLogout }) => (
          <SignedInSurface
            apiClient={apiClient}
            config={config}
            currentUserId={currentUserId}
            health={health}
            onOpenLocal={() => setSurface("local")}
            onLogout={onLogout}
          />
        )}
      </ClerkGate>
    </Suspense>
  );
}

function SignedInSurface({
  apiClient,
  config,
  currentUserId,
  health,
  onOpenLocal,
  onLogout,
}: {
  apiClient: OnlineApiClient;
  config: OnlineRuntimeConfig;
  currentUserId: string;
  health: "checking" | "online" | "offline";
  onOpenLocal: () => void;
  onLogout: () => void;
}) {
  const [profile, setProfile] = useState<ApiProfile | null>(null);
  const [friends, setFriends] = useState<ApiFriendship[]>([]);
  const [friendRequests, setFriendRequests] = useState<ApiFriendRequest[]>([]);
  const [searchResults, setSearchResults] = useState<ApiPublicPlayer[]>([]);
  const [presence, setPresence] = useState<Record<string, FriendProfile["presence"]>>({});
  const [invites, setInvites] = useState<Array<GameInvite & { roomCode: string; fromPlayerId: string }>>([]);
  const [queue, setQueue] = useState<{ mode: OnlineQueueMode; queuedAt: number } | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [activeMatchId, setActiveMatchId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [chatItems, setChatItems] = useState<OnlineChatItem[]>([]);
  const [friendRoom, setFriendRoom] = useState<FriendRoomResponse | null>(null);
  const recoveryHandled = useRef(false);

  const lobbySocket = useMemo(
    () =>
      new OnlineSocketClient({
        apiClient,
        realtimeBaseUrl: config.apiUrl,
        purpose: "lobby",
      }),
    [apiClient, config.apiUrl],
  );
  const lobbyState = useSyncExternalStore(
    lobbySocket.subscribe,
    lobbySocket.getSnapshot,
    lobbySocket.getSnapshot,
  );

  const refreshProfile = useCallback(async () => {
    const data = await apiClient.post<{ profile: ApiProfile }>("api/me/bootstrap", {});
    setProfile(data.profile);
  }, [apiClient]);

  const refreshSocial = useCallback(async () => {
    const [friendData, requestData] = await Promise.all([
      apiClient.get<{ friends: ApiFriendship[] }>("api/friends"),
      apiClient.get<{ requests: ApiFriendRequest[] }>("api/friends/requests"),
    ]);
    setFriends(friendData.friends);
    setFriendRequests(requestData.requests);
  }, [apiClient]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      Promise.all([refreshProfile(), refreshSocial()])
        .catch((error) => {
          if (!cancelled) setNotice(errorText(error));
        })
        .finally(() => {
          if (!cancelled) setBusy(false);
        });
    });
    return () => {
      cancelled = true;
    };
  }, [refreshProfile, refreshSocial]);

  const onLobbyEvent = useCallback((event: ServerEvent) => {
    if (event.type === "queue.status") {
      setQueue({ mode: event.payload.mode, queuedAt: event.payload.queuedAt });
      return;
    }
    if (event.type === "match.found") {
      setQueue(null);
      setFriendRoom(null);
      setActiveMatchId(event.payload.matchId);
      setChatItems([]);
      replaceOnlineQuery("match", event.payload.matchId);
      return;
    }

    if (event.type === "friend.invite.received") {
      const from: FriendProfile = {
        userId: event.payload.from.playerId,
        playerId: event.payload.from.playerId,
        displayName: event.payload.from.displayName,
        avatarUrl: event.payload.from.avatarUrl,
        presence: "online",
      };
      setInvites((current) => [
        ...current.filter((invite) => invite.id !== event.payload.inviteId),
        {
          id: event.payload.inviteId,
          roomCode: event.payload.roomCode,
          fromPlayerId: event.payload.from.playerId,
          from,
          turnDurationMs: event.payload.turnDurationMs,
        },
      ]);
      setNotice(`${from.displayName} 邀你入席。`);
      return;
    }
    if (event.type === "friend.invite.declined") {
      setNotice("对方婉拒了本次约局。");
      return;
    }
    if (event.type === "presence.snapshot") {
      const players = event.payload.players;
      setPresence((current) => {
        const next = { ...current };
        for (const player of players) next[player.playerId] = player.status;
        return next;
      });
    }
  }, []);

  useEffect(() => {
    lobbySocket.connect();
    const unsubscribe = lobbySocket.subscribeEvents(onLobbyEvent);
    const syncNetwork = () => lobbySocket.setNetworkOnline(navigator.onLine);
    syncNetwork();
    window.addEventListener("online", syncNetwork);
    window.addEventListener("offline", syncNetwork);
    return () => {
      unsubscribe();
      lobbySocket.disconnect();
      window.removeEventListener("online", syncNetwork);
      window.removeEventListener("offline", syncNetwork);
    };
  }, [lobbySocket, onLobbyEvent]);

  const friendIdsKey = friends.map((friend) => friend.player.playerId).sort().join(",");
  useEffect(() => {
    if (lobbyState.connectionState !== "connected" || !friendIdsKey) return;
    try {
      lobbySocket.queryPresence(friendIdsKey.split(","));
    } catch {
      // Presence is advisory and never blocks the social panel.
    }
  }, [friendIdsKey, lobbySocket, lobbyState.connectionState]);

  useEffect(() => {
    if (!queue) return;
    const update = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - queue.queuedAt) / 1_000)));
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [queue]);

  useEffect(() => {
    if (recoveryHandled.current || !profile) return;
    recoveryHandled.current = true;
    const params = new URLSearchParams(window.location.search);
    const matchId = params.get("match");
    const roomCode = params.get("room");
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      if (matchId && /^[A-Za-z0-9_-]{8,96}$/.test(matchId)) {
        setActiveMatchId(matchId);
        return;
      }
      if (roomCode && /^[A-HJ-NP-Z2-9]{6}$/i.test(roomCode)) {
        setBusy(true);
        apiClient
          .post<JoinedRoomResponse>("api/rooms/join", { roomCode: roomCode.toUpperCase() })
          .then((joined) => {
            if (cancelled) return;
            setActiveMatchId(joined.matchId);
            replaceOnlineQuery("match", joined.matchId);
          })
          .catch((error) => {
            if (cancelled) return;
            setNotice(errorText(error));
            replaceOnlineQuery(null);
          })
          .finally(() => {
            if (!cancelled) setBusy(false);
          });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [apiClient, profile]);

  const runSocial = useCallback(async (task: () => Promise<unknown>, refresh = true) => {
    setBusy(true);
    try {
      await task();
      if (refresh) await refreshSocial();
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setBusy(false);
    }
  }, [refreshSocial]);

  const createRoom = useCallback(async (duration: FriendRoomDurationMs): Promise<FriendRoomResponse> => {
    if (friendRoom && friendRoom.expiresAt > Date.now() && friendRoom.turnDurationMs === duration) {
      return friendRoom;
    }
    const room = await apiClient.post<FriendRoomResponse>("api/rooms", { turnDurationMs: duration });
    setFriendRoom(room);
    return room;
  }, [apiClient, friendRoom]);

  const match: LobbyMatchState = queue
    ? { phase: "searching", mode: queue.mode, elapsedSeconds }
    : { phase: "idle" };

  if (activeMatchId) {
    return (
      <OnlineGameController
        apiClient={apiClient}
        realtimeBaseUrl={config.apiUrl}
        matchId={activeMatchId}
        onEvent={(event) => {
          if (event.type === "chat.message") {
            setChatItems((current) => [...current, { ...event.payload, kind: "text" as const }].slice(-50));
          } else if (event.type === "emote.message") {
            setChatItems((current) => [
              ...current,
              { id: event.payload.id, userId: event.payload.userId, text: event.payload.emote, createdAt: event.payload.createdAt, kind: "emote" as const },
            ].slice(-50));
          }
        }}
      >
        {(controller) => (
          <OnlineGameView
            controller={controller}
            currentUserId={currentUserId}
            chatItems={chatItems}
            onLeave={() => {
              setActiveMatchId(null);
              setChatItems([]);
              replaceOnlineQuery(null);
              void Promise.all([refreshProfile(), refreshSocial()]);
            }}
            onReport={(playerId) => void runSocial(() => apiClient.post("api/reports", {
              targetType: "user",
              targetId: playerId,
              reportedPlayerId: playerId,
              contextMatchId: activeMatchId,
              reason: "other",
              details: "对局内举报",
            }), false)}
            onBlock={(playerId) => void runSocial(() => apiClient.post("api/blocks", { playerId }))}
          />
        )}
      </OnlineGameController>
    );
  }

  const lobbyFriends = friends.map((friend) =>
    friendProfile(friend.player, presence[friend.player.playerId] ?? "offline"),
  );
  const requestItems: FriendRequestItem[] = friendRequests.map((request) => ({
    id: request.id,
    direction: request.direction,
    player: friendProfile(request.player, presence[request.player.playerId] ?? "offline"),
  }));

  if (!profile) {
    return (
      <div className="online-root online-auth-loading" role="status">
        <span className="online-brand-seal" aria-hidden="true">弈</span>
        <p>{notice ?? "正在同步棋手资料…"}</p>
        <button className="online-button online-button-quiet" type="button" onClick={onOpenLocal}>先体验单机</button>
      </div>
    );
  }

  const connectionNotice =
    health === "offline"
      ? "在线服务健康检查失败，正在自动重试连接。"
      : lobbyState.connectionState === "reconnecting" || lobbyState.connectionState === "offline"
        ? "实时连接中断，正在恢复…"
        : notice ?? (!profile.emailRecoveryEnabled
          ? "当前账号未绑定邮箱，忘记密码后将无法找回。"
          : null);

  return (
    <Lobby
      viewer={{ status: "authenticated", player: lobbyPlayer(profile) }}
      match={match}
      friends={lobbyFriends}
      friendRequests={requestItems}
      searchResults={searchResults.map((player) => friendProfile(player, presence[player.playerId] ?? "offline"))}
      invites={invites}
      authBusy={busy}
      socialBusy={busy}
      notice={connectionNotice}
      onContinueAsGuest={onOpenLocal}
      onLogout={onLogout}
      onStartMatch={(mode) => {
        if (!profile || lobbyState.connectionState !== "connected") {
          setNotice("实时连接尚未就绪，请稍后再试。");
          return;
        }
        try {
          lobbySocket.joinQueue(mode, profile.ranked.rating);
          setQueue({ mode, queuedAt: Date.now() });
        } catch (error) {
          setNotice(errorText(error));
        }
      }}
      onCancelMatch={() => {
        try {
          lobbySocket.leaveQueue();
          setQueue(null);
        } catch (error) {
          setNotice(errorText(error));
        }
      }}
      onCreateFriendRoom={(duration) => {
        setBusy(true);
        createRoom(duration)
          .then(async (room) => {
            const inviteUrl = new URL(window.location.href);
            inviteUrl.searchParams.delete("match");
            inviteUrl.searchParams.set("room", room.roomCode);
            await navigator.clipboard?.writeText(inviteUrl.toString()).catch(() => undefined);
            setNotice(`房间 ${room.roomCode} 已创建，邀请链接已复制。`);
          })
          .catch((error) => setNotice(errorText(error)))
          .finally(() => setBusy(false));
      }}
      onJoinFriendRoom={(roomCode) => {
        setBusy(true);
        apiClient.post<JoinedRoomResponse>("api/rooms/join", { roomCode })
          .then((joined) => {
            setActiveMatchId(joined.matchId);
            replaceOnlineQuery("match", joined.matchId);
          })
          .catch((error) => setNotice(errorText(error)))
          .finally(() => setBusy(false));
      }}
      onSearchFriends={(query) => void runSocial(async () => {
        const data = await apiClient.get<{ players: ApiPublicPlayer[] }>(`api/players/search?q=${encodeURIComponent(query)}`);
        setSearchResults(data.players);
      }, false)}
      onSendFriendRequest={(playerId) => void runSocial(() => apiClient.post("api/friends/requests", { playerId }))}
      onAcceptFriendRequest={(requestId) => void runSocial(() => apiClient.post(`api/friends/requests/${encodeURIComponent(requestId)}/accept`))}
      onRejectFriendRequest={(requestId) => void runSocial(() => apiClient.post(`api/friends/requests/${encodeURIComponent(requestId)}/decline`))}
      onInviteFriend={(playerId) => {
        setBusy(true);
        createRoom(30_000)
          .then((room) => {
            lobbySocket.inviteFriend(playerId, room.roomCode, room.turnDurationMs);
            setNotice("约局邀请已送达。");
          })
          .catch((error) => setNotice(errorText(error)))
          .finally(() => setBusy(false));
      }}
      onAcceptInvite={(inviteId) => {
        const invite = invites.find((item) => item.id === inviteId);
        if (!invite) return;
        setInvites((current) => current.filter((item) => item.id !== inviteId));
        setBusy(true);
        apiClient.post<JoinedRoomResponse>("api/rooms/join", { roomCode: invite.roomCode })
          .then((joined) => {
            setActiveMatchId(joined.matchId);
            replaceOnlineQuery("match", joined.matchId);
          })
          .catch((error) => setNotice(errorText(error)))
          .finally(() => setBusy(false));
      }}
      onDeclineInvite={(inviteId) => {
        try {
          lobbySocket.declineFriendInvite(inviteId);
          setInvites((current) => current.filter((item) => item.id !== inviteId));
        } catch (error) {
          setNotice(errorText(error));
        }
      }}
    />
  );
}

export default AppShell;
