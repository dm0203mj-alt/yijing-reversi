"use client";

import {
  ClerkFailed,
  ClerkLoaded,
  ClerkProvider,
  useAuth,
  useClerk,
} from "@clerk/react";
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { OnlineApiClient } from "../lib/online/api-client";
import {
  CLERK_LOAD_ERROR_REASON,
  guardClerkInitialization,
  type ClerkInitializationResult,
} from "../lib/online/clerk-load";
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

interface LoadDeferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: () => void;
}

function createLoadDeferred(): LoadDeferred {
  let resolve!: () => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<void>((resolvePromise, reject) => {
    resolve = resolvePromise;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve,
    reject: () => rejectPromise(new Error("Clerk reported an initialization error")),
  };
}

export function ClerkUnavailableLobby({
  reason,
  onOpenLocal,
}: {
  reason: string;
  onOpenLocal: () => void;
}) {
  return (
    <Lobby
      viewer={{ status: "anonymous" }}
      authAvailability={{ status: "misconfigured", reason }}
      onContinueAsGuest={onOpenLocal}
    />
  );
}

function ClerkStatusSignal({ notify }: { notify: () => void }) {
  useEffect(() => notify(), [notify]);
  return null;
}

class ClerkRenderBoundary extends Component<
  { children: ReactNode; onOpenLocal: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    // Clerk errors can contain deployment details. The UI intentionally uses
    // a fixed safe message and keeps the local game available.
  }

  render() {
    if (this.state.failed) {
      return (
        <ClerkUnavailableLobby
          reason={CLERK_LOAD_ERROR_REASON}
          onOpenLocal={this.props.onOpenLocal}
        />
      );
    }
    return this.props.children;
  }
}

export default function ClerkGate({ config, onOpenLocal, children }: ClerkGateProps) {
  const deferredRef = useRef<LoadDeferred | null>(null);
  const [initialization, setInitialization] = useState<
    { status: "loading" } | ClerkInitializationResult
  >({ status: "loading" });
  if (deferredRef.current == null) deferredRef.current = createLoadDeferred();

  useEffect(() => {
    let active = true;
    const deferred = deferredRef.current!;
    void guardClerkInitialization(() => deferred.promise).then((result) => {
      if (active) setInitialization(result);
    });
    return () => {
      active = false;
    };
  }, []);

  const markReady = useCallback(() => deferredRef.current?.resolve(), []);
  const markFailed = useCallback(() => deferredRef.current?.reject(), []);

  if (initialization.status === "failed") {
    return (
      <ClerkUnavailableLobby
        reason={initialization.reason}
        onOpenLocal={onOpenLocal}
      />
    );
  }

  return (
    <ClerkRenderBoundary onOpenLocal={onOpenLocal}>
      <ClerkProvider publishableKey={config.clerkPublishableKey} appearance={clerkAppearance}>
        <ClerkLoaded><ClerkStatusSignal notify={markReady} /></ClerkLoaded>
        <ClerkFailed><ClerkStatusSignal notify={markFailed} /></ClerkFailed>
        <ClerkSession config={config} onOpenLocal={onOpenLocal}>{children}</ClerkSession>
      </ClerkProvider>
    </ClerkRenderBoundary>
  );
}

function ClerkSession({ config, onOpenLocal, children }: ClerkGateProps) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const clerk = useClerk();
  const [authFailureReason, setAuthFailureReason] = useState<string | null>(null);
  const getSessionToken = useCallback(async () => {
    try {
      return await getToken();
    } catch {
      return null;
    }
  }, [getToken]);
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

  const openAuth = useCallback(async (mode: "login" | "register") => {
    try {
      if (mode === "register") await clerk.openSignUp();
      else await clerk.openSignIn();
    } catch {
      setAuthFailureReason(CLERK_LOAD_ERROR_REASON);
    }
  }, [clerk]);

  if (authFailureReason) {
    return (
      <ClerkUnavailableLobby
        reason={authFailureReason}
        onOpenLocal={onOpenLocal}
      />
    );
  }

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
        onAuthOpen={(mode) => void openAuth(mode)}
        onContinueAsGuest={onOpenLocal}
      />
    );
  }

  return <>{children({
    apiClient,
    currentUserId: userId,
    health,
    onLogout: () => void clerk.signOut().catch(() => undefined),
  })}</>;
}
