export type PublicEndpointType =
  | "openai"
  | "openai-response"
  | "openai-embedding"
  | "openai-image"
  | "openai-audio"
  | "openai-video"
  | "google-interactions";

export type ModelInputModality = "text" | "image";

export type AdminPluginGit = {
  url: string;
  ref?: string;
  subdir?: string;
  commit: string;
};

export type AdminPlugin = {
  name: string;
  version: string;
  source: string;
  id: string | null;
  git?: AdminPluginGit | null;
  status: "active" | "pending";
  restartRequired: boolean;
  error: string | null;
  capabilities: Array<
    | "chatCompletions"
    | "listModels"
    | "embeddings"
    | "responses"
    | "responsesCompact"
    | "interactions"
    | "imageGenerations"
    | "imageEdits"
    | "audioTranscriptions"
    | "audioSpeech"
    | "videoGenerations"
    | "videoEdits"
    | "videoExtensions"
    | "videoResult"
  >;
  authMethods: AuthMethod[];
  hasKeepalive: boolean;
  hasSubscription: boolean;
  advertisedEndpointTypes: PublicEndpointType[];
  advertisedEndpointTypesOverridden: boolean;
  connectionSettings: ConnectionSettingField[];
};

export type CredentialFieldOption = {
  label: string;
  value: string;
};

export type ConnectionSettingField = {
  key: string;
  label: string;
  description?: string;
  placeholder?: string;
  defaultValue: boolean | string;
} & (
  | { kind: "boolean" }
  | { kind: "select"; options: CredentialFieldOption[] }
  | { kind: "string"; maxLength?: number }
);

export type CredentialField = {
  key: string;
  label: string;
  description?: string;
  placeholder?: string;
  required?: boolean;
  defaultValue?: string;
} & (
  | { kind: "string" | "secret" | "url" }
  | { kind: "textarea"; rows?: number }
  | { kind: "select"; options: CredentialFieldOption[] }
);

export type AuthMethod =
  | {
      id: string;
      label: string;
      type: "credentials";
      fields: CredentialField[];
    }
  | {
      id: string;
      label: string;
      type: "oauth";
      fields?: CredentialField[];
    };

export type OperationLog = {
  id: number;
  action: "add" | "update" | "remove";
  name: string | null;
  source: string | null;
  status: "success" | "failure";
  message: string;
  restartRequired: boolean;
  createdAt: string;
};

export type Connection = {
  id: string;
  providerId: string;
  displayLabel: string;
  hasCredentials: boolean;
  active: boolean;
  keepaliveStatus: "idle" | "ok" | "failed" | "needs_reauth";
  keepaliveError: string | null;
  keepaliveAt: string | null;
  createdAt: string;
  updatedAt: string;
  settings: Record<string, unknown> | null;
  upstreamId?: string | null;
  upstreamLabel?: string | null;
  upstreamStatus?: "provider" | "upstream" | "unresolved";
};

export type SubscriptionLevel = "ok" | "low" | "exhausted" | "unknown";

export type SubscriptionUsageView = {
  type: string;
  group: string | null;
  label: string;
  unit: "currency" | "percent" | "requests" | "tokens";
  currency: string | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetsAt: string | null;
  unlimited: boolean;
  reported: boolean;
  level: SubscriptionLevel;
};

export type SubscriptionView = {
  connectionId: string;
  providerId: string;
  displayLabel: string;
  active: boolean;
  hasCredentials: boolean;
  orphan: boolean;
  support: "supported" | "unsupported";
  status: "unknown" | "ok" | "failed" | "needs_reauth" | "unsupported";
  error: string | null;
  plan: string | null;
  fetchedAt: string | null;
  dueAt: string | null;
  stale: boolean;
  level: SubscriptionLevel;
  usages: SubscriptionUsageView[];
};

export type ConnectionModel = {
  id: string;
  name: string;
  enabled: boolean;
  custom: boolean;
  endpointTypes?: PublicEndpointType[] | null;
  inputModalities?: ModelInputModality[];
};

export type ConnectionModelCatalog = {
  connectionId: string;
  syncedAt: string | null;
  models: ConnectionModel[];
};

export type AdminPublishedConnection = {
  id: string;
  displayLabel: string;
  modelEnabled: boolean;
  keepaliveStatus: Connection["keepaliveStatus"];
  upstreamId?: string | null;
  upstreamLabel?: string | null;
  upstreamStatus?: "provider" | "upstream" | "unresolved";
};

export type AdminPublishedProvider = {
  providerId: string;
  rank: number;
  connections: AdminPublishedConnection[];
};

export type AdminChannelSource = {
  providerId: string;
  upstreamId?: string;
  label: string;
};

export type AdminPublishedModel = {
  publicId: string;
  ownedBy: string;
  providers: AdminPublishedProvider[];
  channelSources?: AdminChannelSource[];
  inputModalities: ModelInputModality[];
  inputModalitiesOverridden: boolean;
};

export type OAuthStart =
  | { type: "authorization_url"; authorizationUrl: string; state: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUrl: string;
      expiresInMs?: number;
      intervalMs?: number;
    }
  | { type: "paste_code" };

export type ClientApiKey = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  userId: string | null;
  channelId: string | null;
  kind?: "client" | "bot";
  externalRef?: string | null;
  managed?: boolean;
  budgetLimitUsd?: string | null;
  budgetSpentUsd?: string;
  budgetReservedUsd?: string;
  budgetAvailableUsd?: string | null;
  budgetTrackedSince?: string | null;
};

export type ChannelModelBinding = {
  providerId: string;
  upstreamId?: string;
  modelId: string;
};

export type ChannelRule =
  | { kind: "all" }
  | {
      kind: "models";
      bindings: ChannelModelBinding[];
      unmatchedModelIds?: string[];
    };

export type ChannelView = {
  id: string;
  name: string;
  ratio: string;
  rule: ChannelRule;
  userCount: number;
  keyCount: number;
};

export type PortalEndpointType = PublicEndpointType;

export type PortalChannel = {
  id: string;
  name: string;
  ratio: string;
  models: Array<{
    id: string;
    name?: string;
    endpoints: PortalEndpointType[];
    inputModalities: ModelInputModality[];
  }>;
};

export type GatewayUser = {
  id: string;
  email: string;
  name: string;
  status: "active" | "disabled";
  balanceUsd: string;
  createdAt: string;
  updatedAt: string;
};

export type LedgerEntry = {
  id: string;
  userId: string;
  deltaUsd: string;
  balanceAfterUsd: string;
  reason: "grant" | "adjust" | "usage" | "topup";
  requestId: string | null;
  note: string | null;
  createdAt: string;
};

export type PaymentOffer = {
  usd: string;
  money: string;
  currency: string;
  payType: string;
};

export type PaymentOrderView = {
  id: string;
  status: "pending" | "paid" | "failed";
  displayStatus: "pending" | "paid" | "failed" | "expired";
  creditUsd: string;
  money: string;
  currency: string;
  payType: string;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
  lastError: string | null;
  payUrl: string | null;
  payPayload: string | null;
};

export type PaymentCatalog = {
  enabled: boolean;
  problems: string[];
  currency: string | null;
  payType: string | null;
  offers: PaymentOffer[];
  orders: PaymentOrderView[];
};

export type PaymentNext = { kind: "link"; url: string } | { kind: "payload"; value: string };

export type UserUsageRequest = {
  id: string;
  startedAt: string;
  endpoint: string;
  requestModel: string | null;
  status: number;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type ApiError = {
  status: number;
  message: string;
};

let csrfToken: string | null = null;

export function setCsrf(token: string | null): void {
  csrfToken = token;
}

export function currentCsrf(): string | null {
  return csrfToken;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? "GET").toUpperCase();
  const body = method !== "GET" && method !== "HEAD" && init.body === undefined ? "{}" : init.body;
  if (body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (init.method && init.method !== "GET" && csrfToken) {
    headers.set("x-viate-csrf", csrfToken);
  }
  const response = await fetch(path, {
    ...init,
    body,
    headers,
    credentials: "same-origin",
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const message =
      data && typeof data === "object" && "error" in data && data.error && typeof data.error === "object" && "message" in data.error
        ? String(data.error.message)
        : `request failed (${response.status})`;
    const error: ApiError = { status: response.status, message };
    throw error;
  }
  return data as T;
}

export type WebIdentity = { user: GatewayUser; canAdmin: boolean };
type WebSession = WebIdentity & { csrf: string };

export async function login(email: string, password: string): Promise<WebIdentity> {
  const { csrf, ...identity } = await api<WebSession>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  setCsrf(csrf);
  return identity;
}

export async function logout(): Promise<void> {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch (error) {
    if (!isApiError(error) || error.status !== 401) throw error;
  }
  setCsrf(null);
}

export async function loadSession(): Promise<WebSession | null> {
  try {
    return await api<WebSession>("/api/auth/session");
  } catch (error) {
    if (isApiError(error) && (error.status === 401 || error.status === 403)) return null;
    throw error;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return Boolean(error && typeof error === "object" && "status" in error && "message" in error);
}
