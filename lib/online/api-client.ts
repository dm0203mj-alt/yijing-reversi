import type { RealtimePurpose } from "./types";

export type GetSessionToken = () => Promise<string | null>;

export interface OnlineApiClientOptions {
  baseUrl: string;
  getToken: GetSessionToken;
  fetch?: typeof globalThis.fetch;
}

interface ApiSuccessEnvelope<T> {
  v: 1;
  data: T;
  requestId?: string;
}

interface ApiErrorEnvelope {
  error?: {
    code?: unknown;
    message?: unknown;
    requestId?: unknown;
    details?: unknown;
  };
}

export interface RealtimeTicketResponse {
  ticket: string;
  expiresAt: number;
  expiresIn: number;
  purpose: RealtimePurpose;
  target: string;
}

export interface RealtimeTicketRequest {
  purpose: RealtimePurpose;
  matchId?: string;
}

export class OnlineApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly requestId?: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "OnlineApiError";
  }
}

function normalizedBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Online API base URL must use HTTP or HTTPS.");
  }
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

function isSuccessEnvelope<T>(value: unknown): value is ApiSuccessEnvelope<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).v === 1 &&
    Object.prototype.hasOwnProperty.call(value, "data")
  );
}

async function readResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OnlineApiError(
      "invalid_server_response",
      response.status,
      "The online service returned an invalid response.",
    );
  }
}

export class OnlineApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(private readonly options: OnlineApiClientOptions) {
    this.baseUrl = normalizedBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.options.getToken();
    if (!token) {
      throw new OnlineApiError(
        "not_authenticated",
        401,
        "Sign in is required for online play.",
      );
    }

    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("Accept", "application/json");
    if (init.body !== undefined && init.body !== null && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, `${this.baseUrl}/`), {
        ...init,
        headers,
        credentials: "omit",
      });
    } catch {
      throw new OnlineApiError(
        "network_error",
        0,
        "Unable to reach the online service.",
      );
    }

    const body = await readResponseBody(response);
    if (!response.ok) {
      const envelope =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as ApiErrorEnvelope)
          : undefined;
      const error = envelope?.error;
      throw new OnlineApiError(
        typeof error?.code === "string" ? error.code : "request_failed",
        response.status,
        typeof error?.message === "string" ? error.message : "The online request failed.",
        typeof error?.requestId === "string" ? error.requestId : undefined,
        error?.details,
      );
    }

    if (!isSuccessEnvelope<T>(body)) {
      throw new OnlineApiError(
        "invalid_server_response",
        response.status,
        "The online service returned an invalid response.",
      );
    }
    return body.data;
  }

  get<T>(path: string, init: Omit<RequestInit, "method"> = {}): Promise<T> {
    return this.request<T>(path, { ...init, method: "GET" });
  }

  post<T>(path: string, body?: unknown, init: Omit<RequestInit, "method" | "body"> = {}): Promise<T> {
    return this.request<T>(path, {
      ...init,
      method: "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  patch<T>(path: string, body: unknown, init: Omit<RequestInit, "method" | "body"> = {}): Promise<T> {
    return this.request<T>(path, {
      ...init,
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  delete<T>(path: string, init: Omit<RequestInit, "method"> = {}): Promise<T> {
    return this.request<T>(path, { ...init, method: "DELETE" });
  }

  getRealtimeTicket(input: RealtimeTicketRequest): Promise<RealtimeTicketResponse> {
    return this.post<RealtimeTicketResponse>("api/realtime-ticket", input);
  }
}

export function createOnlineApiClient(options: OnlineApiClientOptions): OnlineApiClient {
  return new OnlineApiClient(options);
}
