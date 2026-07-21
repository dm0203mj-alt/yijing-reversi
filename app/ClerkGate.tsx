"use client";

import { ClerkProvider, useAuth, useClerk } from "@clerk/react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { OnlineApiClient } from "../lib/online/api-client";
import type { OnlineRuntimeConfig } from "../lib/online/config";
import { Lobby } from "./Lobby";

export interface ClerkSessionRenderProps {
  apiClient: OnlineApiClient;
  currentUserId: string;
  health: "checking" | "online" | "offline";
  onLogout: () => void;
}

export interface ClerkGateProps {
  config: OnlineRuntimeConfig;
  onOpenLocal: () => void;
  children: (session: ClerkSessionRenderProps) => ReactNode;
}

const clerkAppearance = {
  variables: {
    colorPrimary: "#c89552",
    colorBackground: "#180e0a",
    colorInputBackground: "#24150f",
    colorInputText: "#fff7e8",
    colorText: "#fff7e8",
    colorTextSecondary: "#c9b79f",
    colorNeutral: "#e7d8c1",
    borderRadius: "0.9rem",
    fontFamily: '"Noto Serif SC", "Songti SC", serif',
  },
  elements: {
    cardBox: "online-clerk-card-box",
    card: "online-clerk-card",
    modalBackdrop: "online-clerk-backdrop",
  },
} as const;

export default function ClerkGate({ config, onOpenLocal, children }: ClerkGateProps) {
  return (
    <ClerkProvider publishableKey={config.clerkPublishableKey} appearance={clerkAppearance}>
      <ClerkSession config={config} onOpenLocal={onOpenLocal}>{children}</ClerkSession>
    </ClerkProvider>
  );
}

function ClerkSession({ config, onOpenLocal, children }: ClerkGateProps) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const clerk = useClerk();
  const getSessionToken = useCallback(() => getToken(), [getToken]);
  const apiClient = useMemo(
    () => new OnlineApiClient({ baseUrl: config.apiUrl, getToken: getSessionToken }),
    [config.apiUrl, getSessionToken],
  );
  const [health, setHealth] = useState<"checking" | "online" | "offline">("checking");

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${config.apiUrl}/health`, { signal: controller.signal, cache: "no-store" })
      .then((response) => setHealth(response.ok ? "online" : "offline"))
      .catch(() => setHealth("offline"));
    return () => controller.abort();
  }, [config.apiUrl]);

  if (!isLoaded) {
    return (
      <div className="online-root online-auth-loading" role="status">
        <span className="online-brand-seal" aria-hidden="true">弈</span>
        <p>正在恢复棋手身份…</p>
      </div>
    );
  }

  if (!isSignedIn || !userId) {
    return (
      <Lobby
        viewer={{ status: "anonymous" }}
        notice={health === "offline" ? "在线服务暂时不可达，单机模式仍可使用。" : null}
        onAuthOpen={(mode) => {
          if (mode === "register") void clerk.openSignUp();
          else void clerk.openSignIn();
        }}
        onContinueAsGuest={onOpenLocal}
      />
    );
  }

  return <>{children({ apiClient, currentUserId: userId, health, onLogout: () => void clerk.signOut() })}</>;
}
