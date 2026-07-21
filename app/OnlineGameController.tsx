"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { OnlineApiClient } from "../lib/online/api-client";
import {
  OnlineSocketClient,
  type OnlineSocketState,
} from "../lib/online/socket-client";
import type { ServerEvent } from "../lib/online/types";

export interface OnlineGameControllerRenderProps extends OnlineSocketState {
  connect: () => void;
  disconnect: () => void;
  confirmMatch: () => string;
  submitMove: (index: number) => string;
  resignMatch: () => string;
  sendChat: (text: string) => string;
  sendEmote: (emote: string) => string;
  /** Current server-calibrated time for rendering the authoritative deadline. */
  serverNow: () => number;
}

export interface OnlineGameControllerProps {
  apiClient: OnlineApiClient;
  realtimeBaseUrl: string;
  matchId: string;
  autoConnect?: boolean;
  autoConfirm?: boolean;
  client?: OnlineSocketClient;
  onEvent?: (event: ServerEvent) => void;
  children: (controller: OnlineGameControllerRenderProps) => ReactNode;
}

/**
 * React adapter for an authoritative online match. It intentionally exposes no
 * local `applyMove`: the board changes only after OnlineSocketClient accepts a
 * complete server snapshot.
 */
export function OnlineGameController({
  apiClient,
  realtimeBaseUrl,
  matchId,
  autoConnect = true,
  autoConfirm = false,
  client: injectedClient,
  onEvent,
  children,
}: OnlineGameControllerProps) {
  const client = useMemo(
    () =>
      injectedClient ??
      new OnlineSocketClient({
        apiClient,
        realtimeBaseUrl,
        purpose: "game",
        matchId,
      }),
    [apiClient, injectedClient, matchId, realtimeBaseUrl],
  );
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  const confirmedMatch = useRef<string | null>(null);

  useEffect(() => {
    if (autoConnect) client.connect();
    return () => client.disconnect();
  }, [autoConnect, client]);

  useEffect(() => {
    if (!onEvent) return;
    return client.subscribeEvents(onEvent);
  }, [client, onEvent]);

  useEffect(() => {
    const updateNetworkState = () => client.setNetworkOnline(navigator.onLine);
    updateNetworkState();
    window.addEventListener("online", updateNetworkState);
    window.addEventListener("offline", updateNetworkState);
    return () => {
      window.removeEventListener("online", updateNetworkState);
      window.removeEventListener("offline", updateNetworkState);
    };
  }, [client]);

  useEffect(() => {
    if (state.connectionState !== "connected") {
      confirmedMatch.current = null;
      return;
    }
    if (
      !autoConfirm ||
      state.gameSnapshot?.status !== "awaiting-confirmation" ||
      confirmedMatch.current === matchId
    ) {
      return;
    }
    try {
      client.confirmMatch();
      confirmedMatch.current = matchId;
    } catch {
      // A reconnect snapshot will retry while the match still awaits confirmation.
    }
  }, [autoConfirm, client, matchId, state.connectionState, state.gameSnapshot?.status]);

  const controller = useMemo<OnlineGameControllerRenderProps>(
    () => ({
      ...state,
      connect: () => client.connect(),
      disconnect: () => client.disconnect(),
      confirmMatch: () => client.confirmMatch(),
      submitMove: (index) => client.submitMove(index),
      resignMatch: () => client.resignMatch(),
      sendChat: (text) => client.sendChat(text),
      sendEmote: (emote) => client.sendEmote(emote),
      serverNow: () => Date.now() + client.getSnapshot().serverTimeOffsetMs,
    }),
    [client, state],
  );

  return <>{children(controller)}</>;
}

export default OnlineGameController;
