import type { OnlineRepository } from "../db/repository";
import type { ClerkUserSnapshot } from "../auth";

export interface AuthContext {
  userId: string;
  sessionId: string;
}

export interface ApiHandlerContext {
  auth: AuthContext;
  repository: OnlineRepository;
  clerkBootstrap?: ClerkUserSnapshot;
  captureReportSnapshot?: (matchId: string) => Promise<unknown>;
}

export type ApiData = Record<string, unknown> | unknown[];
