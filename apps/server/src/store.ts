import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  MODEL_INPUT_MODALITIES,
  normalizeInputModalities,
  type ModelInputModality,
  type ProviderHandler,
} from "@viateai/sdk";
import {
  filterPublicEndpointTypes,
  parseAdvertisedEndpointTypes,
  parseRequiredEndpointTypes,
  VIATE_PUBLIC_ENDPOINT_TYPES,
  type ProxyEndpointType,
} from "./endpoints.js";
import { decryptSecret, encryptSecret, loadOrCreateCredentialKey } from "./crypto.js";
import { canonicalEmail, hashPassword, verifyPassword } from "./passwords.js";
import { createUserRow, migrateAdminGrants, normalizeName, normalizePassword } from "./accounts.js";
import {
  applyChannelRatio,
  channelSourceKey,
  formatChannelRatio,
  isValidModelId,
  legacyMatchBindings,
  memberMatchesChannelSources,
  normalizeChannelBindings,
  normalizeModelIds,
  parseChannelRatio,
  parseChannelRule,
  readLegacyChannelMatch,
  type Channel,
  type ChannelModelBinding,
  type ChannelModelRule,
  type ChannelSourceSpec,
} from "./channels.js";
import {
  providerUsesUpstreamIdentity,
  resolveConnectionUpstream,
  type ResolvedConnectionUpstream,
} from "./upstream.js";
import { formatCents } from "./epay.js";
import {
  asNano,
  chargeNano,
  formatUsd,
  parsePositiveUsdToNano,
  parseRateUsdToNano,
  parseUsdToNano,
  sqlInteger,
} from "./money.js";
import type { ContextPriceTier } from "./model-prices.js";
import type { SessionRecord } from "./sessions.js";

const VIDEO_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WEB_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type KeepaliveStatus = "idle" | "ok" | "failed" | "needs_reauth";

export type CredentialsChangeSource = "admin" | "keepalive";

export type SubscriptionStatus = "unknown" | "ok" | "failed" | "needs_reauth";

export type SubscriptionUnit = "currency" | "percent" | "requests" | "tokens";

export type StoredSubscriptionUsage = {
  connectionId: string;
  type: string;
  position: number;
  group: string | null;
  label: string;
  unit: SubscriptionUnit;
  currency: string | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetsAt: string | null;
  unlimited: boolean;
  reported: boolean;
};

export type StoredConnection = {
  id: string;
  providerId: string;
  displayLabel: string;
  hasCredentials: boolean;
  active: boolean;
  keepaliveStatus: KeepaliveStatus;
  keepaliveError: string | null;
  keepaliveAt: string | null;
  subscriptionStatus: SubscriptionStatus;
  subscriptionError: string | null;
  subscriptionAt: string | null;
  subscriptionDueAt: string | null;
  subscriptionPlan: string | null;
  createdAt: string;
  updatedAt: string;
  settings: Record<string, unknown> | null;
  upstreamId?: string | null;
  upstreamLabel?: string | null;
  upstreamStatus?: "provider" | "upstream" | "unresolved";
};

export type StoredModel = {
  id: string;
  name: string;
  enabled: boolean;
  custom: boolean;
  contextLength?: number;
  endpointTypes?: ProxyEndpointType[] | null;
  inputModalities?: ModelInputModality[];
};

export type ConnectionModelCatalog = {
  connectionId: string;
  syncedAt: string | null;
  models: StoredModel[];
};

export type ResolvedConnection = {
  connectionId: string;
  providerId: string;
  credentials: unknown;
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

export type RequestLogEndpoint =
  | "chat.completions"
  | "embeddings"
  | "responses"
  | "responses.compact"
  | "interactions"
  | "images.generations"
  | "images.edits"
  | "audio.transcriptions"
  | "audio.speech"
  | "videos.generations"
  | "videos.edits"
  | "videos.extensions"
  | "videos.result";

export type RequestLogOutcome =
  | "success"
  | "upstream_error"
  | "client_error"
  | "aborted"
  | "timeout"
  | "auth_error";

export type RequestAttemptRecord = {
  seq: number;
  providerId: string;
  connectionId: string;
  upstreamModel: string | null;
  status: number | null;
  durationMs: number;
  error: string | null;
};

export type RequestLogRecord = {
  id: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  ttfbMs: number | null;
  endpoint: RequestLogEndpoint;
  stream: boolean;
  status: number;
  outcome: RequestLogOutcome;
  requestModel: string | null;
  upstreamModel: string | null;
  providerId: string | null;
  connectionId: string | null;
  apiKeyId: string | null;
  apiKeyPrefix: string | null;
  userId?: string | null;
  attemptCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  usageSource: "parser" | "estimated" | "missing";
  error: string | null;
  payloadPath: string | null;
  payloadOffset: number | null;
  payloadTruncated: boolean;
};

export type RequestLogStatsWindow = "1m" | "5m" | "1h" | "24h";

export type RequestLogStats = {
  window: RequestLogStatsWindow;
  qps: number;
  tokenTps: number;
  inputTps: number;
  outputTps: number;
  cacheReadTps: number;
  errorRate: number;
  requests: number;
  errors: number;
  aborted: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  series: Array<{ t: number; requests: number; tokens: number }>;
};

export type RequestLogListQuery = {
  from?: string;
  to?: string;
  model?: string;
  connectionId?: string;
  providerId?: string;
  keyId?: string;
  userId?: string;
  endpoint?: string;
  outcome?: RequestLogOutcome;
  before?: string;
  limit?: number;
};

export type RequestLogPage = {
  requests: RequestLogRecord[];
  nextBefore: string | null;
};

export type RequestLogRangeQuery = {
  from: string;
  to: string;
  model?: string;
  connectionId?: string;
  providerId?: string;
  keyId?: string;
  userId?: string;
  endpoint?: string;
  outcome?: RequestLogOutcome;
};

export type RequestLogTokenBreakdown = {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type RequestLogRangeStats = {
  from: string;
  to: string;
  requests: number;
  errors: number;
  aborted: number;
  errorRate: number;
  rpm: number;
  tpm: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  inputTpm: number;
  outputTpm: number;
  cacheReadTpm: number;
  cacheWriteTpm: number;
  avgDurationMs: number | null;
  avgTtfbMs: number | null;
  outputTps: number | null;
  costUsd: string;
  series: Array<{ t: string } & RequestLogTokenBreakdown>;
  byModel: Array<{ model: string } & RequestLogTokenBreakdown>;
  byConnection: Array<{ connectionId: string; providerId: string } & RequestLogTokenBreakdown>;
};

export type StoredApiKey = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  userId: string | null;
  channelId: string | null;
  kind: "client" | "bot";
  externalRef: string | null;
  ownerClientId: string | null;
  budgetLimitUsd: string | null;
  budgetSpentUsd: string;
  budgetReservedUsd: string;
  budgetAvailableUsd: string | null;
  budgetTrackedSince: string | null;
};

export type OAuthClient = {
  id: string;
  name: string;
  redirectUris: string[];
  scopes: string[];
  firstParty: boolean;
  allowHttpRedirects: boolean;
  createdAt: string;
};

export type OAuthTokenGrant = {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope: string;
};

export type ExchangedAuthorizationCode = {
  grant: OAuthTokenGrant;
  clientId: string;
  userId: string;
  email: string;
  name: string;
  scope: string;
  nonce: string | null;
  authTime: number;
};

export type OwnedKeyUsageBucket = {
  keyId: string;
  bucket: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: string;
};

export type { Channel, ChannelModelRule };

export type CreatedApiKey = {
  apiKey: StoredApiKey;
  secret: string;
};

export type StoredVideoRequest = {
  requestId: string;
  connectionId: string;
  providerId: string;
  modelId: string;
  userId: string | null;
  apiKeyId: string | null;
  createdAt: string;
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

export type PaymentOrder = {
  id: string;
  userId: string;
  outTradeNo: string;
  tradeNo: string | null;
  status: "pending" | "paid" | "failed";
  creditUsd: string;
  money: string;
  currency: string;
  payType: string;
  pid: string;
  payUrl: string | null;
  payPayload: string | null;
  lastError: string | null;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
};

export type EpayApplyOutcome = "unknown" | "rejected" | "paid" | "duplicate" | "failed" | "ignored";

export type UserUsageRequest = {
  id: string;
  startedAt: string;
  endpoint: string;
  requestModel: string | null;
  status: number;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type UserUsage = {
  user: GatewayUser;
  ledger: LedgerEntry[];
  requests: UserUsageRequest[];
};

export type PublishedMember = {
  connectionId: string;
  providerId: string;
  modelId: string;
  name: string;
  contextLength: number | null;
  inputModalities: ModelInputModality[] | null;
  displayLabel: string;
  keepaliveStatus: KeepaliveStatus;
  createdAt: string;
  credentials: unknown;
  settings: Record<string, unknown>;
  upstream?: ResolvedConnectionUpstream;
  custom?: boolean;
  endpointTypes?: ProxyEndpointType[] | null;
};

export type PublicModelChild = {
  id: string;
  owned_by: string;
};

export type PublicModel = {
  id: string;
  object: "model";
  owned_by: string;
  name?: string;
  supported_endpoint_types: ProxyEndpointType[];
  context_length?: number;
  input_modalities: ModelInputModality[];
  children?: PublicModelChild[];
};

export type AdminPublishedConnection = {
  id: string;
  displayLabel: string;
  modelEnabled: boolean;
  keepaliveStatus: KeepaliveStatus;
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
  channelSources: AdminChannelSource[];
  inputModalities: ModelInputModality[];
  inputModalitiesOverridden: boolean;
};

export type ModelAlias = {
  alias: string;
  target: string;
  createdAt: string;
  updatedAt: string;
};

type LkgpRecord = {
  modelKey: string;
  providerId: string;
  connectionId: string;
  updatedAt: string;
};

type ModelAliasRow = {
  alias: string;
  target: string;
  created_at: string;
  updated_at: string;
};

type ConnectionRow = {
  id: string;
  provider_id: string;
  credentials_enc: string | null;
  display_label: string | null;
  active: number;
  keepalive_status: string;
  keepalive_error: string | null;
  keepalive_at: string | null;
  subscription_status: string;
  subscription_error: string | null;
  subscription_at: string | null;
  subscription_due_at: string | null;
  subscription_plan: string | null;
  settings: string | null;
  created_at: string;
  updated_at: string;
};

type LogRow = {
  id: number;
  action: string;
  name: string | null;
  source: string | null;
  status: string;
  message: string;
  restart_required: number;
  created_at: string;
};

type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  key_hash: string;
  created_at: string;
  user_id: string | null;
  channel_id: string | null;
  kind: string | null;
  external_ref: string | null;
  owner_client_id: string | null;
  budget_limit_nano: number | bigint | null;
  budget_spent_nano: number | bigint | null;
  budget_tracked_since: string | null;
  budget_reserved_nano?: number | bigint | null;
};

type OAuthClientRow = {
  id: string;
  name: string;
  secret_hash: string;
  redirect_uris: string;
  scopes: string;
  first_party: number;
  allow_http_redirects: number;
  created_at: string;
};

type OAuthCodeRow = {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  expires_at: string;
  used_at: string | null;
  nonce: string | null;
  auth_time: number | bigint | null;
};

type OAuthTokenRow = {
  token_hash: string;
  kind: string;
  client_id: string;
  user_id: string | null;
  scope: string;
  family_id: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

type ChannelRow = {
  id: string;
  name: string;
  ratio_numerator: number | bigint;
  ratio_denominator: number | bigint;
  model_rule: string;
};

type RequestLogRow = {
  id: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  ttfb_ms: number | null;
  endpoint: string;
  stream: number;
  status: number;
  outcome: string;
  request_model: string | null;
  upstream_model: string | null;
  provider_id: string | null;
  connection_id: string | null;
  api_key_id: string | null;
  api_key_prefix: string | null;
  user_id: string | null;
  attempt_count: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  usage_source: string;
  error: string | null;
  payload_path: string | null;
  payload_offset: number | null;
  payload_truncated: number;
};

type VideoRequestRow = {
  request_id: string;
  connection_id: string;
  provider_id: string;
  model_id: string;
  user_id: string | null;
  api_key_id: string | null;
  created_at: string;
};

type RequestAttemptRow = {
  request_id: string;
  seq: number;
  provider_id: string;
  connection_id: string;
  upstream_model: string | null;
  status: number | null;
  duration_ms: number;
  error: string | null;
};

export class AdminStore {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  readonly dataDir: string;
  private readonly credentialsListeners = new Set<(connectionId: string, source: CredentialsChangeSource) => void>();
  private defaultEndpointTypesResolver: ((providerId: string) => ProxyEndpointType[]) | null = null;
  private providerLookup: ((providerId: string) => ProviderHandler | undefined) | null = null;

  private constructor(db: DatabaseSync, key: Buffer, dataDir: string) {
    this.db = db;
    this.key = key;
    this.dataDir = dataDir;
  }

  static async open(
    dataDir: string,
    options?: { providers?: ReadonlyMap<string, ProviderHandler> | readonly ProviderHandler[] },
  ): Promise<AdminStore> {
    await mkdir(dataDir, { recursive: true });
    const key = await loadOrCreateCredentialKey(dataDir);
    const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        credentials_enc TEXT,
        display_label TEXT,
        active INTEGER NOT NULL DEFAULT 0,
        keepalive_status TEXT NOT NULL DEFAULT 'idle',
        keepalive_error TEXT,
        keepalive_at TEXT,
        subscription_status TEXT NOT NULL DEFAULT 'unknown',
        subscription_error TEXT,
        subscription_at TEXT,
        subscription_due_at TEXT,
        subscription_plan TEXT,
        settings TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        name TEXT,
        source TEXT,
        status TEXT NOT NULL,
        message TEXT NOT NULL,
        restart_required INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS operation_logs_created_at ON operation_logs(created_at DESC);
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS connection_models (
        connection_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        synced_at TEXT NOT NULL,
        context_length INTEGER,
        custom INTEGER NOT NULL DEFAULT 0,
        endpoint_types TEXT,
        input_modalities TEXT,
        PRIMARY KEY (connection_id, model_id),
        FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS published_model_providers (
        model_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        rank INTEGER NOT NULL,
        PRIMARY KEY (model_id, provider_id)
      );
      CREATE TABLE IF NOT EXISTS model_input_modalities (
        model_id TEXT PRIMARY KEY,
        input_modalities TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS routing_lkgp (
        model_key TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_aliases (
        alias TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_advertised_endpoints (
        provider_id TEXT PRIMARY KEY,
        endpoint_types TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        ttfb_ms INTEGER,
        endpoint TEXT NOT NULL,
        stream INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        request_model TEXT,
        upstream_model TEXT,
        provider_id TEXT,
        connection_id TEXT,
        api_key_id TEXT,
        api_key_prefix TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        usage_source TEXT NOT NULL DEFAULT 'missing',
        error TEXT,
        payload_path TEXT,
        payload_offset INTEGER,
        payload_truncated INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS request_logs_started_at ON request_logs(started_at DESC);
      CREATE INDEX IF NOT EXISTS request_logs_model_started ON request_logs(request_model, started_at DESC);
      CREATE INDEX IF NOT EXISTS request_logs_connection_started ON request_logs(connection_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS request_attempts (
        request_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        provider_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        upstream_model TEXT,
        status INTEGER,
        duration_ms INTEGER NOT NULL,
        error TEXT,
        PRIMARY KEY (request_id, seq),
        FOREIGN KEY (request_id) REFERENCES request_logs(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS video_requests (
        request_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        user_id TEXT,
        api_key_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request_stats_minute (
        bucket TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        request_model TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        aborted INTEGER NOT NULL DEFAULT 0,
        duration_ms_sum INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket, endpoint, request_model, provider_id, connection_id)
      );
    `);
    migrateConnections(db);
    migrateConnectionModels(db);
    migrateSubscription(db);
    migrateConnectionSettings(db);
    migrateUsers(db);
    migrateAdminGrants(db);
    migrateWebSessions(db);
    migrateApiKeyBudgets(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_balance_holds (
        request_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        hold_nano INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    releaseOutstandingHolds(db);
    const store = new AdminStore(db, key, dataDir);
    if (options?.providers) {
      const map =
        options.providers instanceof Map
          ? options.providers
          : new Map((options.providers as readonly ProviderHandler[]).map((provider) => [provider.id, provider]));
      store.setProviderLookup((providerId) => map.get(providerId));
    }
    store.reconcileLegacyChannelRules();
    return store;
  }

  close(): void {
    this.credentialsListeners.clear();
    this.db.close();
  }

  onCredentialsChanged(listener: (connectionId: string, source: CredentialsChangeSource) => void): () => void {
    this.credentialsListeners.add(listener);
    return () => {
      this.credentialsListeners.delete(listener);
    };
  }

  private notifyCredentialsChanged(connectionId: string, source: CredentialsChangeSource = "admin"): void {
    for (const listener of this.credentialsListeners) {
      listener(connectionId, source);
    }
  }

  listConnections(): StoredConnection[] {
    const rows = this.db.prepare("SELECT * FROM connections ORDER BY created_at, id").all() as ConnectionRow[];
    return rows.map((row) => this.toConnection(row));
  }

  getConnection(id: string): StoredConnection | null {
    const row = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as ConnectionRow | undefined;
    return row ? this.toConnection(row) : null;
  }

  createConnection(providerId: string, displayLabel?: string): StoredConnection {
    const trimmed = providerId.trim();
    if (!trimmed) {
      throw Object.assign(new Error("providerId is required"), { statusCode: 400 });
    }
    const label = displayLabel?.trim() || null;
    const latest = this.db
      .prepare("SELECT created_at FROM connections ORDER BY created_at DESC, id DESC LIMIT 1")
      .get() as { created_at: string } | undefined;
    let now = new Date().toISOString();
    if (latest && latest.created_at >= now) {
      const next = Date.parse(latest.created_at);
      now = new Date((Number.isNaN(next) ? Date.now() : next) + 1).toISOString();
    }
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO connections (id, provider_id, credentials_enc, display_label, active, keepalive_status, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 0, 'idle', ?, ?)`,
      )
      .run(id, trimmed, label, now, now);
    const created = this.getConnection(id);
    if (!created) {
      throw new Error("failed to create connection");
    }
    return created;
  }

  putCredentials(
    id: string,
    credentials: unknown,
    displayLabel?: string,
    initiator?: WebSessionSubject,
    source: CredentialsChangeSource = "admin",
  ): StoredConnection {
    const existing = this.requireRow(id);
    const now = new Date().toISOString();
    const enc = encryptSecret(this.key, JSON.stringify(credentials ?? null));
    const label = displayLabel?.trim() ? displayLabel.trim() : existing.display_label;
    this.updateConnection(
      `UPDATE connections
       SET credentials_enc = ?, display_label = ?, keepalive_status = 'idle', keepalive_error = NULL, updated_at = ?
       WHERE id = ?`,
      initiator, enc, label, now, id,
    );
    const updated = this.requireConnection(id);
    this.notifyCredentialsChanged(id, source);
    return updated;
  }

  setDisplayLabel(id: string, displayLabel: string, initiator?: WebSessionSubject): StoredConnection {
    this.requireRow(id);
    const label = displayLabel.trim() || null;
    this.updateConnection(
      "UPDATE connections SET display_label = ?, updated_at = ? WHERE id = ?",
      initiator, label, new Date().toISOString(), id,
    );
    return this.requireConnection(id);
  }

  private updateConnection(sql: string, initiator: WebSessionSubject | undefined, ...values: SQLInputValue[]): void {
    if (!initiator) {
      this.db.prepare(sql).run(...values);
      return;
    }
    // The operator CLI uses another SQLite connection. Authorize in the write itself,
    // not in a separate read that can become stale before the update acquires the lock.
    const { changes } = this.db.prepare(`${sql} AND EXISTS (${ACTIVE_ADMIN_SUBJECT})`)
      .run(...values, initiator.userId, initiator.passwordVersion);
    if (changes === 0) {
      throw Object.assign(new Error("admin access required"), { statusCode: 403 });
    }
  }

  setConnectionSettings(id: string, settings: Record<string, unknown> | null): StoredConnection {
    this.requireRow(id);
    this.db
      .prepare("UPDATE connections SET settings = ?, updated_at = ? WHERE id = ?")
      .run(settings === null ? null : JSON.stringify(settings), new Date().toISOString(), id);
    return this.requireConnection(id);
  }

  clearCredentials(id: string): StoredConnection {
    this.requireRow(id);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE connections
         SET credentials_enc = NULL, display_label = NULL, active = 0, keepalive_status = 'idle', keepalive_error = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, id);
    const updated = this.requireConnection(id);
    this.notifyCredentialsChanged(id);
    return updated;
  }

  getCredentials(id: string): unknown {
    const row = this.requireRow(id);
    if (!row.credentials_enc) {
      return null;
    }
    return JSON.parse(decryptSecret(this.key, row.credentials_enc)) as unknown;
  }

  setActive(id: string, active: boolean): StoredConnection {
    const existing = this.requireConnection(id);
    if (active) {
      if (!existing.hasCredentials) {
        throw Object.assign(new Error("connection has no credentials"), { statusCode: 400 });
      }
      this.db
        .prepare("UPDATE connections SET active = 1, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
    } else {
      this.db.prepare("UPDATE connections SET active = 0, updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    }
    return this.requireConnection(id);
  }

  setKeepalive(
    id: string,
    status: KeepaliveStatus,
    error?: string | null,
  ): StoredConnection {
    this.requireRow(id);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE connections SET keepalive_status = ?, keepalive_error = ?, keepalive_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, error ?? null, now, now, id);
    return this.requireConnection(id);
  }

  deleteConnection(id: string): void {
    const result = this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
    if (result.changes === 0) {
      throw Object.assign(new Error("connection not found"), { statusCode: 404 });
    }
    this.notifyCredentialsChanged(id);
  }

  listSubscriptionUsages(): StoredSubscriptionUsage[] {
    const rows = this.db
      .prepare(
        `SELECT connection_id, type, position, group_label, label, unit, currency, used, "limit", remaining, resets_at, unlimited, reported
         FROM connection_usages
         ORDER BY connection_id, position, type`,
      )
      .all() as SubscriptionUsageRow[];
    return rows.map((row) => toSubscriptionUsage(row));
  }

  saveSubscriptionSuccess(
    id: string,
    input: {
      plan: string | null;
      dueAt: string;
      usages: Array<Omit<StoredSubscriptionUsage, "connectionId">>;
    },
  ): void {
    this.requireRow(id);
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `UPDATE connections
           SET subscription_status = 'ok', subscription_error = NULL, subscription_at = ?, subscription_due_at = ?, subscription_plan = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, input.dueAt, input.plan, now, id);
      this.db.prepare("DELETE FROM connection_usages WHERE connection_id = ?").run(id);
      const insert = this.db.prepare(
        `INSERT INTO connection_usages (
           connection_id, type, position, group_label, label, unit, currency, used, "limit", remaining, resets_at, unlimited, reported
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const usage of input.usages) {
        insert.run(
          id,
          usage.type,
          usage.position,
          usage.group,
          usage.label,
          usage.unit,
          usage.currency,
          usage.used,
          usage.limit,
          usage.remaining,
          usage.resetsAt,
          usage.unlimited ? 1 : 0,
          usage.reported ? 1 : 0,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveSubscriptionFailure(id: string, status: "failed" | "needs_reauth", error: string): void {
    this.requireRow(id);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE connections
         SET subscription_status = ?, subscription_error = ?, subscription_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(status, error, now, now, id);
  }

  getConnectionModels(id: string): ConnectionModelCatalog {
    this.requireRow(id);
    const rows = this.db
      .prepare(
        `SELECT model_id, name, enabled, synced_at, context_length, custom, endpoint_types, input_modalities
         FROM connection_models
         WHERE connection_id = ?
         ORDER BY model_id`,
      )
      .all(id) as ConnectionModelRow[];
    if (rows.length === 0) {
      return { connectionId: id, syncedAt: null, models: [] };
    }
    let syncedAt: string | null = null;
    for (const row of rows) {
      if (row.custom === 1) {
        continue;
      }
      if (!syncedAt || row.synced_at > syncedAt) {
        syncedAt = row.synced_at;
      }
    }
    return {
      connectionId: id,
      syncedAt,
      models: rows.map((row) => {
        const inputModalities = readStoredInputModalities(row.input_modalities);
        const endpointTypes = readStoredEndpointTypes(row.endpoint_types);
        return {
          id: row.model_id,
          name: row.name,
          enabled: row.enabled === 1,
          custom: row.custom === 1,
          ...(typeof row.context_length === "number" ? { contextLength: row.context_length } : {}),
          ...(row.custom === 1 || (endpointTypes && endpointTypes.length > 0) ? { endpointTypes } : {}),
          ...(inputModalities ? { inputModalities } : {}),
        };
      }),
    };
  }

  replaceConnectionModels(
    id: string,
    models: Array<{ id: string; name?: string; context_length?: number; input_modalities?: readonly string[] }>,
  ): ConnectionModelCatalog {
    this.requireRow(id);
    const previousRows = this.db
      .prepare(
        `SELECT model_id, name, enabled, synced_at, context_length, custom, endpoint_types, input_modalities
         FROM connection_models
         WHERE connection_id = ?`,
      )
      .all(id) as ConnectionModelRow[];
    const previous = new Map(previousRows.map((row) => [row.model_id, row]));
    const seen = new Set<string>();
    const next: Array<{
      id: string;
      name: string;
      enabled: boolean;
      custom: boolean;
      syncedAt: string;
      contextLength?: number;
      endpointTypes: ProxyEndpointType[] | null;
      inputModalities: ModelInputModality[] | null;
    }> = [];
    const syncedAt = new Date().toISOString();
    for (const model of models) {
      const modelId = model.id.trim();
      if (!modelId || seen.has(modelId)) {
        continue;
      }
      seen.add(modelId);
      const prior = previous.get(modelId);
      const priorEndpoints = prior ? readStoredEndpointTypes(prior.endpoint_types) : null;
      const context =
        typeof model.context_length === "number" && Number.isFinite(model.context_length) && model.context_length > 0
          ? Math.trunc(model.context_length)
          : undefined;
      const inputModalities = normalizeInputModalities(model.input_modalities);
      next.push({
        id: modelId,
        name: model.name?.trim() || modelId,
        enabled: prior ? prior.enabled === 1 : true,
        custom: false,
        syncedAt,
        endpointTypes: priorEndpoints && priorEndpoints.length > 0 ? priorEndpoints : null,
        inputModalities: inputModalities.length > 0 ? inputModalities : null,
        ...(context ? { contextLength: context } : {}),
      });
    }
    for (const row of previousRows) {
      if (row.custom !== 1 || seen.has(row.model_id)) {
        continue;
      }
      next.push({
        id: row.model_id,
        name: row.name,
        enabled: row.enabled === 1,
        custom: true,
        syncedAt: row.synced_at,
        endpointTypes: readStoredEndpointTypes(row.endpoint_types),
        inputModalities: readStoredInputModalities(row.input_modalities),
        ...(typeof row.context_length === "number" ? { contextLength: row.context_length } : {}),
      });
    }
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM connection_models WHERE connection_id = ?").run(id);
      const insert = this.db.prepare(
        `INSERT INTO connection_models (connection_id, model_id, name, enabled, synced_at, context_length, custom, endpoint_types, input_modalities)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const model of next) {
        insert.run(
          id,
          model.id,
          model.name,
          model.enabled ? 1 : 0,
          model.syncedAt,
          model.contextLength ?? null,
          model.custom ? 1 : 0,
          model.endpointTypes ? JSON.stringify(model.endpointTypes) : null,
          model.inputModalities ? JSON.stringify(model.inputModalities) : null,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getConnectionModels(id);
  }

  addConnectionModel(
    id: string,
    input: { id: string; name?: string; endpointTypes?: unknown; inputModalities?: unknown },
  ): ConnectionModelCatalog {
    this.requireRow(id);
    const modelId = input.id.trim();
    if (!modelId) {
      throw Object.assign(new Error("model id is required"), { statusCode: 400 });
    }
    const name = input.name?.trim() || modelId;
    const endpointTypes = parseRequiredEndpointTypes(input.endpointTypes);
    const inputModalities =
      input.inputModalities === undefined ? null : parseRequiredInputModalities(input.inputModalities);
    try {
      this.db
        .prepare(
          `INSERT INTO connection_models (connection_id, model_id, name, enabled, synced_at, context_length, custom, endpoint_types, input_modalities)
           VALUES (?, ?, ?, 1, ?, NULL, 1, ?, ?)`,
        )
        .run(
          id,
          modelId,
          name,
          new Date().toISOString(),
          JSON.stringify(endpointTypes),
          inputModalities ? JSON.stringify(inputModalities) : null,
        );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw Object.assign(new Error("model already exists"), { statusCode: 409 });
      }
      throw error;
    }
    return this.getConnectionModels(id);
  }

  setConnectionModelEndpointTypes(id: string, modelId: string, endpointTypes: unknown): ConnectionModelCatalog {
    this.requireRow(id);
    const row = this.db
      .prepare("SELECT custom FROM connection_models WHERE connection_id = ? AND model_id = ?")
      .get(id, modelId) as { custom: number } | undefined;
    if (!row) {
      throw Object.assign(new Error("model not found"), { statusCode: 404 });
    }
    const types = parseRequiredEndpointTypes(endpointTypes);
    this.db
      .prepare("UPDATE connection_models SET endpoint_types = ? WHERE connection_id = ? AND model_id = ?")
      .run(JSON.stringify(types), id, modelId);
    return this.getConnectionModels(id);
  }

  clearConnectionModelEndpointTypes(id: string, modelId: string): ConnectionModelCatalog {
    this.requireRow(id);
    const row = this.db
      .prepare("SELECT custom FROM connection_models WHERE connection_id = ? AND model_id = ?")
      .get(id, modelId) as { custom: number } | undefined;
    if (!row) {
      throw Object.assign(new Error("model not found"), { statusCode: 404 });
    }
    if (row.custom === 1) {
      throw Object.assign(new Error("custom model requires endpoint types"), { statusCode: 400 });
    }
    this.db
      .prepare("UPDATE connection_models SET endpoint_types = NULL WHERE connection_id = ? AND model_id = ?")
      .run(id, modelId);
    return this.getConnectionModels(id);
  }

  deleteConnectionModel(id: string, modelId: string): ConnectionModelCatalog {
    this.requireRow(id);
    const row = this.db
      .prepare("SELECT custom FROM connection_models WHERE connection_id = ? AND model_id = ?")
      .get(id, modelId) as { custom: number } | undefined;
    if (!row) {
      throw Object.assign(new Error("model not found"), { statusCode: 404 });
    }
    if (row.custom !== 1) {
      throw Object.assign(new Error("synced model cannot be removed"), { statusCode: 400 });
    }
    this.db.prepare("DELETE FROM connection_models WHERE connection_id = ? AND model_id = ?").run(id, modelId);
    return this.getConnectionModels(id);
  }

  setConnectionModelEnabled(id: string, modelId: string, enabled: boolean): ConnectionModelCatalog {
    this.requireRow(id);
    const result = this.db
      .prepare("UPDATE connection_models SET enabled = ? WHERE connection_id = ? AND model_id = ?")
      .run(enabled ? 1 : 0, id, modelId);
    if (result.changes === 0) {
      throw Object.assign(new Error("model not found"), { statusCode: 404 });
    }
    return this.getConnectionModels(id);
  }

  setConnectionModelsEnabled(id: string, modelIds: string[], enabled: boolean): ConnectionModelCatalog {
    this.requireRow(id);
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of modelIds) {
      const modelId = raw.trim();
      if (!modelId || seen.has(modelId)) continue;
      seen.add(modelId);
      unique.push(modelId);
    }
    if (unique.length === 0) {
      return this.getConnectionModels(id);
    }
    const placeholders = unique.map(() => "?").join(", ");
    this.db.exec("BEGIN");
    try {
      const found = this.db
        .prepare(`SELECT model_id FROM connection_models WHERE connection_id = ? AND model_id IN (${placeholders})`)
        .all(id, ...unique) as Array<{ model_id: string }>;
      if (found.length !== unique.length) {
        throw Object.assign(new Error("model not found"), { statusCode: 404 });
      }
      const update = this.db.prepare(
        "UPDATE connection_models SET enabled = ? WHERE connection_id = ? AND model_id = ?",
      );
      for (const modelId of unique) {
        update.run(enabled ? 1 : 0, id, modelId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getConnectionModels(id);
  }

  listPublishedMembers(filter?: { modelId?: string; providerId?: string }): PublishedMember[] {
    const clauses = [
      "c.active = 1",
      "c.credentials_enc IS NOT NULL",
      "c.keepalive_status != 'needs_reauth'",
      "cm.enabled = 1",
    ];
    const params: string[] = [];
    if (filter?.modelId) {
      clauses.push("cm.model_id = ?");
      params.push(filter.modelId);
    }
    if (filter?.providerId) {
      clauses.push("c.provider_id = ?");
      params.push(filter.providerId);
    }
    const rows = this.db
      .prepare(
        `SELECT c.id AS connection_id, c.provider_id, c.display_label, c.keepalive_status,
                c.credentials_enc, c.settings, c.created_at, cm.model_id, cm.name, cm.context_length, cm.custom,
                cm.endpoint_types, cm.input_modalities
         FROM connection_models cm
         INNER JOIN connections c ON c.id = cm.connection_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY c.created_at, c.id, cm.model_id`,
      )
      .all(...params) as Array<{
      connection_id: string;
      provider_id: string;
      display_label: string | null;
      keepalive_status: string;
      credentials_enc: string;
      settings: string | null;
      created_at: string;
      model_id: string;
      name: string;
      context_length: number | null;
      custom: number;
      endpoint_types: string | null;
      input_modalities: string | null;
    }>;
    return rows.map((row) => {
      const custom = row.custom === 1;
      const credentials = JSON.parse(decryptSecret(this.key, row.credentials_enc)) as unknown;
      const settings = readStoredSettings(row.settings) ?? {};
      const upstream = this.resolveUpstreamFor(row.provider_id, row.connection_id, credentials, settings);
      return {
        connectionId: row.connection_id,
        providerId: row.provider_id,
        modelId: row.model_id,
        name: row.name,
        contextLength: typeof row.context_length === "number" ? row.context_length : null,
        inputModalities: readStoredInputModalities(row.input_modalities),
        displayLabel: row.display_label?.trim() || row.connection_id,
        keepaliveStatus: (row.keepalive_status as KeepaliveStatus) || "idle",
        createdAt: row.created_at,
        credentials,
        settings,
        upstream,
        custom,
        endpointTypes: readStoredEndpointTypes(row.endpoint_types),
      };
    });
  }

  listPublicCatalog(providerIds?: readonly string[] | null): { object: "list"; data: PublicModel[] } {
    let members = this.listPublishedMembers();
    const unfiltered = !providerIds;
    if (providerIds) {
      const allowed = new Set(providerIds);
      members = members.filter((member) => allowed.has(member.providerId));
    }
    const grouped = this.groupPublishedMembers(members);
    const aliasByName = new Map(this.listModelAliases().map((entry) => [entry.alias, entry.target]));
    const entries = new Map<string, PublicModel>();
    for (const [modelId, modelMembers] of grouped) {
      if (aliasByName.has(modelId)) {
        continue;
      }
      entries.set(modelId, this.toPublicModel(modelId, modelMembers, unfiltered));
    }
    for (const [alias, target] of aliasByName) {
      const targetMembers = resolveAliasTargetMembers(target, members, grouped);
      if (targetMembers.length > 0) {
        entries.set(alias, this.toAliasPublicModel(alias, targetMembers));
      }
    }
    const data = [...entries.keys()].sort().map((id) => entries.get(id)!);
    return { object: "list", data };
  }

  hasRegisteredModelForSources(modelId: string, sources: readonly ChannelSourceSpec[]): boolean {
    if (sources.length === 0) {
      return false;
    }
    const providerIds = [...new Set(sources.map((source) => source.providerId))];
    const placeholders = providerIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT c.id, c.provider_id, c.credentials_enc, c.settings
         FROM connection_models cm
         INNER JOIN connections c ON c.id = cm.connection_id
         WHERE cm.model_id = ? AND c.provider_id IN (${placeholders})`,
      )
      .all(modelId, ...providerIds) as Array<{
      id: string;
      provider_id: string;
      credentials_enc: string | null;
      settings: string | null;
    }>;
    for (const row of rows) {
      let credentials: unknown = null;
      if (row.credentials_enc) {
        try {
          credentials = JSON.parse(decryptSecret(this.key, row.credentials_enc)) as unknown;
        } catch {
          credentials = null;
        }
      }
      const settings = readStoredSettings(row.settings) ?? {};
      const upstream = this.resolveUpstreamFor(row.provider_id, row.id, credentials, settings);
      if (memberMatchesChannelSources({ providerId: row.provider_id, upstream }, sources)) {
        return true;
      }
    }
    return false;
  }

  listChannels(): Channel[] {
    const rows = this.db.prepare("SELECT * FROM channels ORDER BY id").all() as ChannelRow[];
    return rows.map((row) => toChannel(row));
  }

  getChannel(id: string): Channel | null {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as ChannelRow | undefined;
    return row ? toChannel(row) : null;
  }

  listUserChannelIds(userId: string): string[] {
    this.requireUser(userId);
    const rows = this.db
      .prepare("SELECT channel_id FROM user_channels WHERE user_id = ? ORDER BY channel_id")
      .all(userId) as Array<{ channel_id: string }>;
    return rows.map((row) => row.channel_id);
  }

  userHasChannel(userId: string, channelId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM user_channels WHERE user_id = ? AND channel_id = ?")
      .get(userId, channelId) as { ok: number } | undefined;
    return Boolean(row);
  }

  setUserChannels(userId: string, channelIds: string[]): string[] {
    this.requireUser(userId);
    if (!Array.isArray(channelIds)) {
      throw Object.assign(new Error("channelIds is required"), { statusCode: 400 });
    }
    const known = new Set(this.listChannels().map((channel) => channel.id));
    const unique: string[] = [];
    const seen: Record<string, true> = {};
    for (const channelId of channelIds) {
      if (typeof channelId !== "string") {
        throw Object.assign(new Error("unknown channel"), { statusCode: 400 });
      }
      const trimmed = channelId.trim();
      if (!trimmed || !known.has(trimmed)) {
        throw Object.assign(new Error("unknown channel"), { statusCode: 400 });
      }
      if (seen[trimmed]) {
        continue;
      }
      seen[trimmed] = true;
      unique.push(trimmed);
    }
    unique.sort();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM user_channels WHERE user_id = ?").run(userId);
      const insert = this.db.prepare("INSERT INTO user_channels (user_id, channel_id) VALUES (?, ?)");
      for (const channelId of unique) {
        insert.run(userId, channelId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return unique;
  }

  listChannelCatalog(channel: Channel): { object: "list"; data: PublicModel[] } {
    if (channel.rule.kind === "all") {
      return this.listPublicCatalog();
    }
    const allowedByModel = new Map<string, ChannelSourceSpec[]>();
    for (const binding of channel.rule.bindings) {
      let sources = allowedByModel.get(binding.modelId);
      if (!sources) {
        sources = [];
        allowedByModel.set(binding.modelId, sources);
      }
      sources.push(
        binding.upstreamId !== undefined
          ? { providerId: binding.providerId, upstreamId: binding.upstreamId }
          : { providerId: binding.providerId },
      );
    }
    if (allowedByModel.size === 0) {
      return { object: "list", data: [] };
    }
    const members = this.listPublishedMembers();
    const grouped = this.groupPublishedMembers(members);
    const aliasByName = new Map(this.listModelAliases().map((entry) => [entry.alias, entry.target]));
    const entries = new Map<string, PublicModel>();
    for (const [modelId, allowedSources] of allowedByModel) {
      const aliasTarget = aliasByName.get(modelId);
      if (aliasTarget !== undefined) {
        const targetMembers = resolveAliasTargetMembers(aliasTarget, members, grouped).filter((member) =>
          memberMatchesChannelSources(member, allowedSources),
        );
        if (targetMembers.length > 0) {
          entries.set(modelId, this.toAliasPublicModel(modelId, targetMembers));
        }
        continue;
      }
      const modelMembers = (grouped.get(modelId) ?? []).filter((member) =>
        memberMatchesChannelSources(member, allowedSources),
      );
      if (modelMembers.length > 0) {
        entries.set(modelId, this.toPublicModel(modelId, modelMembers, false));
      }
    }
    const data = [...entries.keys()].sort().map((id) => entries.get(id)!);
    return { object: "list", data };
  }

  createChannel(input: { name: string; ratio: string; rule: ChannelModelRule }): Channel {
    const name = input.name.trim();
    if (!name) {
      throw Object.assign(new Error("name is required"), { statusCode: 400 });
    }
    const ratio = parseChannelRatio(input.ratio);
    const rule = parseChannelRule(input.rule, { allowUnmatched: false });
    this.validateChannelBindingsAgainstProviders(rule);
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO channels (id, name, ratio_numerator, ratio_denominator, model_rule)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, name, ratio.numerator, ratio.denominator, JSON.stringify(rule));
    return this.requireChannel(id);
  }

  updateChannel(id: string, input: { name: string; ratio: string; rule: ChannelModelRule }): Channel {
    const existing = this.requireChannel(id);
    const name = input.name.trim();
    if (!name) {
      throw Object.assign(new Error("name is required"), { statusCode: 400 });
    }
    const ratio = parseChannelRatio(input.ratio);
    const rule = parseChannelRule(input.rule, { allowUnmatched: true });
    this.validateChannelBindingsAgainstProviders(rule);
    if (rule.kind === "models" && rule.unmatchedModelIds && rule.unmatchedModelIds.length > 0) {
      const existingUnmatched = new Set(
        existing.rule.kind === "models" ? (existing.rule.unmatchedModelIds ?? []) : [],
      );
      for (const modelId of rule.unmatchedModelIds) {
        if (!existingUnmatched.has(modelId)) {
          throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
        }
      }
    }
    this.db
      .prepare(
        `UPDATE channels
         SET name = ?, ratio_numerator = ?, ratio_denominator = ?, model_rule = ?
         WHERE id = ?`,
      )
      .run(name, ratio.numerator, ratio.denominator, JSON.stringify(rule), id);
    return this.requireChannel(id);
  }

  private validateChannelBindingsAgainstProviders(rule: ChannelModelRule): void {
    if (rule.kind !== "models" || !this.providerLookup) {
      return;
    }
    for (const binding of rule.bindings) {
      const provider = this.providerLookup(binding.providerId);
      if (!provider) {
        continue;
      }
      const usesUpstream = providerUsesUpstreamIdentity(provider);
      if (usesUpstream && binding.upstreamId === undefined) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
      if (!usesUpstream && binding.upstreamId !== undefined) {
        throw Object.assign(new Error("rule is invalid"), { statusCode: 400 });
      }
    }
  }

  deleteChannel(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db.prepare("SELECT id FROM channels WHERE id = ?").get(id) as { id: string } | undefined;
      if (!exists) {
        throw Object.assign(new Error("channel not found"), { statusCode: 404 });
      }
      // Keep api_keys rows and their non-null channel_id so bound keys fail closed (403)
      // instead of falling through to the unbound full-catalog 1x path.
      this.db.prepare("DELETE FROM user_channels WHERE channel_id = ?").run(id);
      this.db.prepare("DELETE FROM channels WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  reconcileLegacyChannelRules(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT id, model_rule FROM channels").all() as Array<{
        id: string;
        model_rule: string;
      }>;
      const update = this.db.prepare("UPDATE channels SET model_rule = ? WHERE id = ?");
      let publishedCandidates:
        | Array<{
            providerId: string;
            upstreamId?: string;
            modelId: string;
            endpointTypes: ProxyEndpointType[];
          }>
        | null = null;
      type RegisteredConnectionSource = {
        connectionId: string;
        providerId: string;
        upstream: ResolvedConnectionUpstream;
      };
      let registeredIndex:
        | {
            byModel: Map<string, RegisteredConnectionSource[]>;
            byProviderModel: Map<string, RegisteredConnectionSource[]>;
            aliasByName: Map<string, string>;
          }
        | null = null;

      const loadPublishedCandidates = () => {
        if (publishedCandidates) {
          return publishedCandidates;
        }
        const members = this.listPublishedMembers();
        const grouped = this.groupPublishedMembers(members);
        const aliasByName = new Map(this.listModelAliases().map((entry) => [entry.alias, entry.target]));
        const items: Array<{
          providerId: string;
          upstreamId?: string;
          modelId: string;
          endpointTypes: ProxyEndpointType[];
        }> = [];
        const addGroupedMembers = (externalModelId: string, modelMembers: PublishedMember[]) => {
          const bySource = new Map<string, { spec: ChannelSourceSpec; members: PublishedMember[] }>();
          for (const member of modelMembers) {
            const upstream = member.upstream ?? { kind: "provider" };
            if (upstream.kind === "unresolved") {
              continue;
            }
            const spec: ChannelSourceSpec =
              upstream.kind === "upstream"
                ? { providerId: member.providerId, upstreamId: upstream.upstreamId }
                : { providerId: member.providerId };
            const key = channelSourceKey(spec);
            const bucket = bySource.get(key);
            if (bucket) {
              bucket.members.push(member);
            } else {
              bySource.set(key, { spec, members: [member] });
            }
          }
          for (const { spec, members: sourceMembers } of bySource.values()) {
            items.push({
              providerId: spec.providerId,
              ...(spec.upstreamId !== undefined ? { upstreamId: spec.upstreamId } : {}),
              modelId: externalModelId,
              endpointTypes: this.endpointTypesForMembers(sourceMembers),
            });
          }
        };
        for (const [modelId, modelMembers] of grouped) {
          if (aliasByName.has(modelId)) {
            continue;
          }
          addGroupedMembers(modelId, modelMembers);
        }
        for (const [alias, target] of aliasByName) {
          const targetMembers = resolveAliasTargetMembers(target, members, grouped);
          addGroupedMembers(alias, targetMembers);
        }
        publishedCandidates = items;
        return items;
      };

      const loadRegisteredIndex = () => {
        if (registeredIndex) {
          return registeredIndex;
        }
        const regRows = this.db
          .prepare(
            `SELECT c.id AS connection_id, c.provider_id, c.credentials_enc, c.settings, cm.model_id
             FROM connection_models cm
             INNER JOIN connections c ON c.id = cm.connection_id`,
          )
          .all() as Array<{
          connection_id: string;
          provider_id: string;
          credentials_enc: string | null;
          settings: string | null;
          model_id: string;
        }>;
        const resolvedByConnection = new Map<string, ResolvedConnectionUpstream>();
        const byModel = new Map<string, RegisteredConnectionSource[]>();
        const byProviderModel = new Map<string, RegisteredConnectionSource[]>();
        for (const reg of regRows) {
          const providerId = reg.provider_id.trim();
          const modelId = reg.model_id.trim();
          if (!isValidModelId(providerId) || !isValidModelId(modelId)) {
            continue;
          }
          let upstream = resolvedByConnection.get(reg.connection_id);
          if (!upstream) {
            let credentials: unknown = null;
            if (reg.credentials_enc) {
              try {
                credentials = JSON.parse(decryptSecret(this.key, reg.credentials_enc)) as unknown;
              } catch {
                credentials = null;
              }
            }
            const settings = readStoredSettings(reg.settings) ?? {};
            upstream = this.resolveUpstreamFor(providerId, reg.connection_id, credentials, settings);
            resolvedByConnection.set(reg.connection_id, upstream);
          }
          const entry: RegisteredConnectionSource = {
            connectionId: reg.connection_id,
            providerId,
            upstream,
          };
          const modelList = byModel.get(modelId);
          if (modelList) {
            modelList.push(entry);
          } else {
            byModel.set(modelId, [entry]);
          }
          const pmKey = `${providerId}\u0000${modelId}`;
          const pmList = byProviderModel.get(pmKey);
          if (pmList) {
            pmList.push(entry);
          } else {
            byProviderModel.set(pmKey, [entry]);
          }
        }
        const aliasByName = new Map(this.listModelAliases().map((entry) => [entry.alias, entry.target]));
        registeredIndex = { byModel, byProviderModel, aliasByName };
        return registeredIndex;
      };

      const registeredSourcesForExternalModel = (
        externalModelId: string,
        providerFilter: string | null,
      ): RegisteredConnectionSource[] => {
        const { byModel, byProviderModel, aliasByName } = loadRegisteredIndex();
        const aliasTarget = aliasByName.get(externalModelId);
        let sources: RegisteredConnectionSource[];
        if (aliasTarget !== undefined) {
          const trimmed = aliasTarget.trim();
          const slash = trimmed.indexOf("/");
          let pinned: RegisteredConnectionSource[] | undefined;
          if (slash > 0 && slash < trimmed.length - 1) {
            const targetProvider = trimmed.slice(0, slash);
            const targetModel = trimmed.slice(slash + 1);
            const hit = byProviderModel.get(`${targetProvider}\u0000${targetModel}`);
            if (hit && hit.length > 0) {
              pinned = hit;
            }
          }
          sources = pinned ?? byModel.get(trimmed) ?? [];
        } else {
          sources = byModel.get(externalModelId) ?? [];
        }
        return providerFilter !== null ? sources.filter((entry) => entry.providerId === providerFilter) : sources;
      };

      for (const row of rows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.model_rule) as unknown;
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("kind" in parsed)) {
          continue;
        }
        if (parsed.kind === "all") {
          continue;
        }
        const legacy = readLegacyChannelMatch(parsed);
        if (legacy) {
          const bindings = legacyMatchBindings(legacy, loadPublishedCandidates());
          update.run(JSON.stringify({ kind: "models", bindings } satisfies ChannelModelRule), row.id);
          continue;
        }
        if (parsed.kind !== "models") {
          continue;
        }
        const record = parsed as Record<string, unknown>;
        if (Array.isArray(record.bindings)) {
          const existingBindings = normalizeChannelBindings(record.bindings, false);
          const hasCoarseForResolver = existingBindings.some(
            (binding) =>
              binding.upstreamId === undefined &&
              providerUsesUpstreamIdentity(this.providerLookup?.(binding.providerId)),
          );
          if (!hasCoarseForResolver) {
            continue;
          }
          const existingUnmatched = Array.isArray(record.unmatchedModelIds)
            ? normalizeModelIds(record.unmatchedModelIds, false)
            : [];
          const nextBindings: ChannelModelBinding[] = [];
          const unresolvedCoarseModels: string[] = [];
          for (const binding of existingBindings) {
            if (
              binding.upstreamId !== undefined ||
              !providerUsesUpstreamIdentity(this.providerLookup?.(binding.providerId))
            ) {
              nextBindings.push(binding);
              continue;
            }
            const sources = registeredSourcesForExternalModel(binding.modelId, binding.providerId);
            let emitted = 0;
            for (const source of sources) {
              if (source.upstream.kind === "upstream") {
                nextBindings.push({
                  providerId: source.providerId,
                  upstreamId: source.upstream.upstreamId,
                  modelId: binding.modelId,
                });
                emitted += 1;
              }
            }
            if (emitted === 0) {
              unresolvedCoarseModels.push(binding.modelId);
            }
          }
          const finalBindings = normalizeChannelBindings(nextBindings, false);
          const nextUnmatched = [...existingUnmatched];
          for (const modelId of unresolvedCoarseModels) {
            if (!finalBindings.some((binding) => binding.modelId === modelId)) {
              nextUnmatched.push(modelId);
            }
          }
          const finalUnmatched = normalizeModelIds(nextUnmatched, false);
          const nextRule: ChannelModelRule =
            finalUnmatched.length > 0
              ? { kind: "models", bindings: finalBindings, unmatchedModelIds: finalUnmatched }
              : { kind: "models", bindings: finalBindings };
          update.run(JSON.stringify(nextRule), row.id);
          continue;
        }
        if (!Array.isArray(record.modelIds)) {
          continue;
        }
        const legacyProviderId =
          typeof record.providerId === "string" && record.providerId.trim() ? record.providerId.trim() : null;
        const modelIds = normalizeModelIds(record.modelIds, false);
        const rawBindings: ChannelModelBinding[] = [];
        const rawUnmatched: string[] = [];
        for (const modelId of modelIds) {
          const sources = registeredSourcesForExternalModel(modelId, legacyProviderId);
          let emitted = 0;
          for (const source of sources) {
            if (source.upstream.kind === "upstream") {
              rawBindings.push({
                providerId: source.providerId,
                upstreamId: source.upstream.upstreamId,
                modelId,
              });
              emitted += 1;
            } else if (source.upstream.kind === "provider") {
              rawBindings.push({ providerId: source.providerId, modelId });
              emitted += 1;
            }
          }
          if (emitted === 0) {
            rawUnmatched.push(modelId);
          }
        }
        const bindings = normalizeChannelBindings(rawBindings, false);
        const unmatchedModelIds = normalizeModelIds(rawUnmatched, false);
        const nextRule: ChannelModelRule =
          unmatchedModelIds.length > 0
            ? { kind: "models", bindings, unmatchedModelIds }
            : { kind: "models", bindings };
        update.run(JSON.stringify(nextRule), row.id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  channelView(channel: Channel): { id: string; name: string; ratio: string; rule: ChannelModelRule } {
    return {
      id: channel.id,
      name: channel.name,
      ratio: formatChannelRatio(channel.ratioNumerator, channel.ratioDenominator),
      rule: channel.rule,
    };
  }

  listChannelViews(): Array<{
    id: string;
    name: string;
    ratio: string;
    rule: ChannelModelRule;
    userCount: number;
    keyCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT c.*,
                COALESCE(uc.user_count, 0) AS user_count,
                COALESCE(ak.key_count, 0) AS key_count
         FROM channels c
         LEFT JOIN (SELECT channel_id, COUNT(*) AS user_count FROM user_channels GROUP BY channel_id) uc
           ON uc.channel_id = c.id
         LEFT JOIN (SELECT channel_id, COUNT(*) AS key_count FROM api_keys WHERE channel_id IS NOT NULL GROUP BY channel_id) ak
           ON ak.channel_id = c.id
         ORDER BY c.id`,
      )
      .all() as Array<ChannelRow & { user_count: number | bigint; key_count: number | bigint }>;
    return rows.map((row) => ({
      ...this.channelView(toChannel(row)),
      userCount: numberFrom(row.user_count),
      keyCount: numberFrom(row.key_count),
    }));
  }

  channelUsageView(channel: Channel): {
    id: string;
    name: string;
    ratio: string;
    rule: ChannelModelRule;
    userCount: number;
    keyCount: number;
  } {
    const counts = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM user_channels WHERE channel_id = ?) AS user_count,
           (SELECT COUNT(*) FROM api_keys WHERE channel_id = ?) AS key_count`,
      )
      .get(channel.id, channel.id) as { user_count: number | bigint; key_count: number | bigint };
    return {
      ...this.channelView(channel),
      userCount: numberFrom(counts.user_count),
      keyCount: numberFrom(counts.key_count),
    };
  }

  listConnectionProviderIds(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT provider_id FROM connections ORDER BY provider_id")
      .all() as Array<{ provider_id: string }>;
    return rows.map((row) => row.provider_id);
  }

  setDefaultEndpointTypesResolver(resolver: ((providerId: string) => ProxyEndpointType[]) | null): void {
    this.defaultEndpointTypesResolver = resolver;
  }

  setProviderLookup(lookup: ((providerId: string) => ProviderHandler | undefined) | null): void {
    this.providerLookup = lookup;
  }

  private resolveUpstreamFor(
    providerId: string,
    connectionId: string,
    credentials: unknown,
    settings: Record<string, unknown>,
  ): ResolvedConnectionUpstream {
    const provider = this.providerLookup?.(providerId);
    return resolveConnectionUpstream(provider, {
      connectionId,
      providerId,
      credentials,
      settings,
    });
  }

  connectionAdminView(connection: StoredConnection): StoredConnection {
    const row = this.db
      .prepare("SELECT credentials_enc, settings FROM connections WHERE id = ?")
      .get(connection.id) as { credentials_enc: string | null; settings: string | null } | undefined;
    let credentials: unknown = null;
    if (row?.credentials_enc) {
      try {
        credentials = JSON.parse(decryptSecret(this.key, row.credentials_enc)) as unknown;
      } catch {
        credentials = null;
      }
    }
    const settings = readStoredSettings(row?.settings ?? null) ?? {};
    const upstream = this.resolveUpstreamFor(connection.providerId, connection.id, credentials, settings);
    return {
      ...connection,
      upstreamId: upstream.kind === "upstream" ? upstream.upstreamId : null,
      upstreamLabel: upstream.kind === "upstream" ? upstream.upstreamLabel : null,
      upstreamStatus: upstream.kind,
    };
  }

  listAdminConnections(): StoredConnection[] {
    return this.listConnections().map((connection) => this.connectionAdminView(connection));
  }

  hasExplicitAdvertisedEndpointTypes(providerId: string): boolean {
    const id = providerId.trim();
    if (!id) {
      return false;
    }
    const row = this.db
      .prepare("SELECT 1 FROM provider_advertised_endpoints WHERE provider_id = ?")
      .get(id);
    return row !== undefined;
  }

  getAdvertisedEndpointTypes(providerId: string): ProxyEndpointType[] {
    const id = providerId.trim();
    if (!id) {
      return [];
    }
    const row = this.db
      .prepare("SELECT endpoint_types FROM provider_advertised_endpoints WHERE provider_id = ?")
      .get(id) as { endpoint_types: string } | undefined;
    if (!row) {
      return this.defaultEndpointTypesResolver ? filterPublicEndpointTypes(this.defaultEndpointTypesResolver(id)) : [];
    }
    try {
      return parseAdvertisedEndpointTypes(JSON.parse(row.endpoint_types) as unknown);
    } catch {
      return [];
    }
  }

  setAdvertisedEndpointTypes(providerId: string, types: unknown): ProxyEndpointType[] {
    const id = providerId.trim();
    if (!id) {
      throw Object.assign(new Error("providerId is required"), { statusCode: 400 });
    }
    const advertised = parseAdvertisedEndpointTypes(types);
    this.db
      .prepare(
        `INSERT INTO provider_advertised_endpoints (provider_id, endpoint_types, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET endpoint_types = excluded.endpoint_types, updated_at = excluded.updated_at`,
      )
      .run(id, JSON.stringify(advertised), new Date().toISOString());
    return advertised;
  }

  clearAdvertisedEndpointTypes(providerId: string): ProxyEndpointType[] {
    const id = providerId.trim();
    if (!id) {
      throw Object.assign(new Error("providerId is required"), { statusCode: 400 });
    }
    this.db.prepare("DELETE FROM provider_advertised_endpoints WHERE provider_id = ?").run(id);
    return this.getAdvertisedEndpointTypes(id);
  }

  listAdminPublishedModels(): AdminPublishedModel[] {
    const grouped = this.groupPublishedMembers(this.listPublishedMembers());
    const overrides = new Map(
      (
        this.db
          .prepare("SELECT model_id, input_modalities FROM model_input_modalities")
          .all() as Array<{ model_id: string; input_modalities: string }>
      ).map((row) => [row.model_id, readStoredInputModalities(row.input_modalities)]),
    );
    const inventory = this.db
      .prepare(
        `SELECT c.id, c.provider_id, c.display_label, c.keepalive_status, c.created_at,
                c.credentials_enc, c.settings, cm.model_id, cm.enabled
         FROM connection_models cm
         INNER JOIN connections c ON c.id = cm.connection_id
         WHERE c.active = 1 AND c.credentials_enc IS NOT NULL
         ORDER BY c.created_at, c.id`,
      )
      .all() as Array<{
      id: string;
      provider_id: string;
      display_label: string | null;
      keepalive_status: string;
      created_at: string;
      credentials_enc: string;
      settings: string | null;
      model_id: string;
      enabled: number;
    }>;
    const inventoryUpstream = new Map<string, ResolvedConnectionUpstream>();
    const models: AdminPublishedModel[] = [];
    for (const modelId of [...grouped.keys()].sort()) {
      const members = grouped.get(modelId) ?? [];
      const providerIds = this.providerOrder(modelId, members);
      this.prunePublishedModelProviders(modelId, providerIds);
      const providers: AdminPublishedProvider[] = providerIds.map((providerId, rank) => ({
        providerId,
        rank,
        connections: inventory
          .filter((row) => row.model_id === modelId && row.provider_id === providerId)
          .map((row) => {
            let upstream = inventoryUpstream.get(row.id);
            if (!upstream) {
              let credentials: unknown = null;
              try {
                credentials = JSON.parse(decryptSecret(this.key, row.credentials_enc)) as unknown;
              } catch {
                credentials = null;
              }
              upstream = this.resolveUpstreamFor(
                row.provider_id,
                row.id,
                credentials,
                readStoredSettings(row.settings) ?? {},
              );
              inventoryUpstream.set(row.id, upstream);
            }
            return {
              id: row.id,
              displayLabel: row.display_label?.trim() || row.id,
              modelEnabled: row.enabled === 1,
              keepaliveStatus: (row.keepalive_status as KeepaliveStatus) || "idle",
              upstreamId: upstream.kind === "upstream" ? upstream.upstreamId : null,
              upstreamLabel: upstream.kind === "upstream" ? upstream.upstreamLabel : null,
              upstreamStatus: upstream.kind,
            };
          }),
      }));
      const sourceSeen = new Set<string>();
      const channelSources: AdminChannelSource[] = [];
      for (const member of members) {
        const upstream = member.upstream ?? { kind: "provider" };
        if (upstream.kind === "unresolved") {
          continue;
        }
        const source: AdminChannelSource =
          upstream.kind === "upstream"
            ? {
                providerId: member.providerId,
                upstreamId: upstream.upstreamId,
                label: upstream.upstreamLabel,
              }
            : {
                providerId: member.providerId,
                label: member.providerId,
              };
        const key = channelSourceKey(source);
        if (sourceSeen.has(key)) {
          continue;
        }
        sourceSeen.add(key);
        channelSources.push(source);
      }
      channelSources.sort((left, right) => {
        if (left.providerId !== right.providerId) {
          return left.providerId < right.providerId ? -1 : 1;
        }
        const lu = left.upstreamId ?? "";
        const ru = right.upstreamId ?? "";
        return lu < ru ? -1 : lu > ru ? 1 : 0;
      });
      const uniqueProviders = new Set(members.map((member) => member.providerId));
      const overridden = overrides.get(modelId) ?? null;
      models.push({
        publicId: modelId,
        ownedBy: uniqueProviders.size === 1 ? [...uniqueProviders][0]! : "viate",
        providers,
        channelSources,
        inputModalities: overridden ?? aggregateInputModalities(members),
        inputModalitiesOverridden: overridden !== null,
      });
    }
    return models;
  }

  setPublishedModelProviders(modelId: string, providerIds: string[]): AdminPublishedModel[] {
    const members = this.listPublishedMembers({ modelId });
    const contributing = this.providerOrder(modelId, members);
    if (contributing.length === 0) {
      throw Object.assign(new Error("model is not published"), { statusCode: 404 });
    }
    if (!isPermutation(providerIds, contributing)) {
      throw Object.assign(new Error("providerIds must be a permutation of contributing providers"), {
        statusCode: 400,
      });
    }
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM published_model_providers WHERE model_id = ?").run(modelId);
      const insert = this.db.prepare(
        "INSERT INTO published_model_providers (model_id, provider_id, rank) VALUES (?, ?, ?)",
      );
      providerIds.forEach((providerId, rank) => {
        insert.run(modelId, providerId, rank);
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listAdminPublishedModels();
  }

  setModelInputModalities(modelId: string, inputModalities: unknown): AdminPublishedModel[] {
    const members = this.listPublishedMembers({ modelId });
    if (members.length === 0) {
      throw Object.assign(new Error("model is not published"), { statusCode: 404 });
    }
    const parsed = parseRequiredInputModalities(inputModalities);
    this.db
      .prepare(
        `INSERT INTO model_input_modalities (model_id, input_modalities, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(model_id) DO UPDATE SET
           input_modalities = excluded.input_modalities,
           updated_at = excluded.updated_at`,
      )
      .run(modelId, JSON.stringify(parsed), new Date().toISOString());
    return this.listAdminPublishedModels();
  }

  clearModelInputModalities(modelId: string): AdminPublishedModel[] {
    this.db.prepare("DELETE FROM model_input_modalities WHERE model_id = ?").run(modelId);
    return this.listAdminPublishedModels();
  }

  orderMembers(members: PublishedMember[]): PublishedMember[] {
    if (members.length <= 1) {
      return members.slice();
    }
    const byModel = this.groupPublishedMembers(members);
    const ordered: PublishedMember[] = [];
    for (const modelId of byModel.keys()) {
      const group = byModel.get(modelId) ?? [];
      const ranks = new Map(this.providerOrder(modelId, group).map((providerId, rank) => [providerId, rank]));
      ordered.push(
        ...group.slice().sort((a, b) => {
          const rankDelta = (ranks.get(a.providerId) ?? 0) - (ranks.get(b.providerId) ?? 0);
          if (rankDelta !== 0) {
            return rankDelta;
          }
          if (a.createdAt !== b.createdAt) {
            return a.createdAt < b.createdAt ? -1 : 1;
          }
          return a.connectionId < b.connectionId ? -1 : 1;
        }),
      );
    }
    return ordered;
  }

  getLkgp(modelKey: string): LkgpRecord | null {
    const row = this.db
      .prepare("SELECT model_key, provider_id, connection_id, updated_at FROM routing_lkgp WHERE model_key = ?")
      .get(modelKey) as
      | { model_key: string; provider_id: string; connection_id: string; updated_at: string }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      modelKey: row.model_key,
      providerId: row.provider_id,
      connectionId: row.connection_id,
      updatedAt: row.updated_at,
    };
  }

  setLkgp(modelKey: string, providerId: string, connectionId: string): void {
    this.db
      .prepare(
        `INSERT INTO routing_lkgp (model_key, provider_id, connection_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(model_key) DO UPDATE SET
           provider_id = excluded.provider_id,
           connection_id = excluded.connection_id,
           updated_at = excluded.updated_at`,
      )
      .run(modelKey, providerId, connectionId, new Date().toISOString());
  }

  listModelAliases(): ModelAlias[] {
    const rows = this.db
      .prepare("SELECT alias, target, created_at, updated_at FROM model_aliases ORDER BY alias ASC")
      .all() as ModelAliasRow[];
    return rows.map((row) => toModelAlias(row));
  }

  resolveModelAlias(requestModel: string): string {
    const name = requestModel.trim();
    if (!name) {
      return requestModel;
    }
    const row = this.db.prepare("SELECT target FROM model_aliases WHERE alias = ?").get(name) as
      | { target: string }
      | undefined;
    return row?.target ?? requestModel;
  }

  upsertModelAlias(alias: string, target: string): ModelAlias {
    const name = requiredAliasPart(alias, "alias is required");
    const dest = requiredAliasPart(target, "target is required");
    if (name === dest) {
      throw Object.assign(new Error("alias cannot equal target"), { statusCode: 400 });
    }
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      const targetIsAlias = this.db.prepare("SELECT 1 AS ok FROM model_aliases WHERE alias = ?").get(dest) as
        | { ok: number }
        | undefined;
      if (targetIsAlias) {
        throw Object.assign(new Error("target is an alias"), { statusCode: 400 });
      }
      const aliasIsTarget = this.db
        .prepare("SELECT 1 AS ok FROM model_aliases WHERE target = ? AND alias != ?")
        .get(name, name) as { ok: number } | undefined;
      if (aliasIsTarget) {
        throw Object.assign(new Error("alias is already a target"), { statusCode: 400 });
      }
      const existing = this.db.prepare("SELECT 1 AS ok FROM model_aliases WHERE alias = ?").get(name) as
        | { ok: number }
        | undefined;
      if (existing) {
        this.db.prepare("UPDATE model_aliases SET target = ?, updated_at = ? WHERE alias = ?").run(dest, now, name);
      } else {
        this.db
          .prepare("INSERT INTO model_aliases (alias, target, created_at, updated_at) VALUES (?, ?, ?, ?)")
          .run(name, dest, now, now);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.requireModelAlias(name);
  }

  deleteModelAlias(alias: string): void {
    const name = alias.trim();
    const result = name ? this.db.prepare("DELETE FROM model_aliases WHERE alias = ?").run(name) : { changes: 0 };
    if (Number(result.changes) === 0) {
      throw Object.assign(new Error("alias not found"), { statusCode: 404 });
    }
  }

  private groupPublishedMembers(members: PublishedMember[]): Map<string, PublishedMember[]> {
    const grouped = new Map<string, PublishedMember[]>();
    for (const member of members) {
      const modelId = member.modelId.trim();
      if (!modelId) {
        continue;
      }
      const list = grouped.get(modelId);
      if (list) {
        list.push(member);
      } else {
        grouped.set(modelId, [member]);
      }
    }
    return grouped;
  }

  private endpointTypesForMembers(members: PublishedMember[]): ProxyEndpointType[] {
    const seen: Record<string, true> = {};
    for (const member of members) {
      const own = member.endpointTypes && member.endpointTypes.length > 0
        ? member.endpointTypes
        : this.getAdvertisedEndpointTypes(member.providerId);
      for (const type of own) {
        seen[type] = true;
      }
    }
    return VIATE_PUBLIC_ENDPOINT_TYPES.filter((type) => seen[type]);
  }

  private toAliasPublicModel(alias: string, targetMembers: PublishedMember[]): PublicModel {
    const providerIds = [...new Set(targetMembers.map((member) => member.providerId))];
    let contextLength: number | undefined;
    for (const member of targetMembers) {
      if (typeof member.contextLength === "number" && (contextLength === undefined || member.contextLength > contextLength)) {
        contextLength = member.contextLength;
      }
    }
    const inputModalities = this.modelInputModalitiesFor(targetMembers[0]!.modelId, targetMembers);
    return {
      id: alias,
      object: "model",
      owned_by: providerIds.length === 1 ? providerIds[0]! : "viate",
      supported_endpoint_types: this.endpointTypesForMembers(targetMembers),
      ...(contextLength ? { context_length: contextLength } : {}),
      input_modalities: inputModalities,
    };
  }

  private toPublicModel(modelId: string, members: PublishedMember[], pruneGlobalOrder = false): PublicModel {
    const providerIds = this.providerOrder(modelId, members);
    if (pruneGlobalOrder) {
      this.prunePublishedModelProviders(modelId, providerIds);
    }
    const name = members.map((member) => member.name.trim()).find((value) => value && value !== modelId);
    let contextLength: number | undefined;
    for (const member of members) {
      if (typeof member.contextLength === "number" && (contextLength === undefined || member.contextLength > contextLength)) {
        contextLength = member.contextLength;
      }
    }
    const proxyFields = {
      supported_endpoint_types: this.endpointTypesForMembers(members),
      ...(name ? { name } : {}),
      ...(contextLength ? { context_length: contextLength } : {}),
      input_modalities: this.modelInputModalitiesFor(modelId, members),
    };
    if (providerIds.length <= 1) {
      return {
        id: modelId,
        object: "model",
        owned_by: providerIds[0] ?? "viate",
        ...proxyFields,
      };
    }
    return {
      id: modelId,
      object: "model",
      owned_by: "viate",
      ...proxyFields,
      children: providerIds.map((providerId) => ({
        id: `${providerId}/${modelId}`,
        owned_by: providerId,
      })),
    };
  }

  private providerOrder(modelId: string, members: PublishedMember[]): string[] {
    const firstSeen: string[] = [];
    const seen: Record<string, true> = {};
    for (const member of members) {
      if (seen[member.providerId]) {
        continue;
      }
      seen[member.providerId] = true;
      firstSeen.push(member.providerId);
    }
    const stored = (
      this.db
        .prepare(
          "SELECT provider_id FROM published_model_providers WHERE model_id = ? ORDER BY rank ASC, provider_id ASC",
        )
        .all(modelId) as Array<{ provider_id: string }>
    )
      .map((row) => row.provider_id)
      .filter((providerId) => seen[providerId]);
    const storedSet: Record<string, true> = {};
    for (const providerId of stored) {
      storedSet[providerId] = true;
    }
    return [...stored, ...firstSeen.filter((providerId) => !storedSet[providerId])];
  }

  private modelInputModalitiesFor(modelId: string, members: PublishedMember[]): ModelInputModality[] {
    const row = this.db
      .prepare("SELECT input_modalities FROM model_input_modalities WHERE model_id = ?")
      .get(modelId) as { input_modalities: string } | undefined;
    const override = row ? readStoredInputModalities(row.input_modalities) : null;
    return override ?? aggregateInputModalities(members);
  }

  private requireModelAlias(alias: string): ModelAlias {
    const row = this.db
      .prepare("SELECT alias, target, created_at, updated_at FROM model_aliases WHERE alias = ?")
      .get(alias) as ModelAliasRow | undefined;
    if (!row) {
      throw Object.assign(new Error("alias not found"), { statusCode: 404 });
    }
    return toModelAlias(row);
  }

  private prunePublishedModelProviders(modelId: string, contributing: string[]): void {
    const keep: Record<string, true> = {};
    for (const providerId of contributing) {
      keep[providerId] = true;
    }
    const rows = this.db
      .prepare("SELECT provider_id FROM published_model_providers WHERE model_id = ?")
      .all(modelId) as Array<{ provider_id: string }>;
    for (const row of rows) {
      if (!keep[row.provider_id]) {
        this.db
          .prepare("DELETE FROM published_model_providers WHERE model_id = ? AND provider_id = ?")
          .run(modelId, row.provider_id);
      }
    }
  }

  resolveActiveConnection(): ResolvedConnection | null {
    const row = this.db.prepare("SELECT * FROM connections WHERE active = 1 LIMIT 1").get() as ConnectionRow | undefined;
    if (!row) {
      return null;
    }
    return this.toResolved(row);
  }

  listResolvedConnections(): ResolvedConnection[] {
    const rows = this.db.prepare("SELECT * FROM connections").all() as ConnectionRow[];
    return rows.filter((row) => row.credentials_enc).map((row) => this.toResolved(row));
  }

  listApiKeys(userId?: string): StoredApiKey[] {
    const stmt =
      userId === undefined
        ? this.db.prepare(
            `SELECT k.*, COALESCE(h.reserved_nano, 0) AS budget_reserved_nano
             FROM api_keys k
             LEFT JOIN (
               SELECT api_key_id, SUM(hold_nano) AS reserved_nano
               FROM api_key_budget_holds
               GROUP BY api_key_id
             ) h ON h.api_key_id = k.id
             ORDER BY k.created_at DESC, k.id`,
          )
        : this.db.prepare(
            `SELECT k.*, COALESCE(h.reserved_nano, 0) AS budget_reserved_nano
             FROM api_keys k
             LEFT JOIN (
               SELECT api_key_id, SUM(hold_nano) AS reserved_nano
               FROM api_key_budget_holds
               GROUP BY api_key_id
             ) h ON h.api_key_id = k.id
             WHERE k.user_id = ?
             ORDER BY k.created_at DESC, k.id`,
          );
    stmt.setReadBigInts(true);
    const rows = (userId === undefined ? stmt.all() : stmt.all(userId)) as ApiKeyRow[];
    return rows.map((row) => this.toApiKey(row));
  }

  createApiKey(
    name: string,
    userId: string,
    channelId?: string | null,
    options?: { budgetLimitUsd?: string | null },
  ): CreatedApiKey {
    const trimmed = name.trim();
    if (!trimmed) {
      throw Object.assign(new Error("name is required"), { statusCode: 400 });
    }
    const ownerId = userId.trim();
    if (!ownerId) {
      throw Object.assign(new Error("user is required"), { statusCode: 400 });
    }
    if (!this.db.prepare("SELECT id FROM users WHERE id = ?").get(ownerId)) {
      throw Object.assign(new Error("user not found"), { statusCode: 404 });
    }
    const requested = typeof channelId === "string" ? channelId.trim() : "";
    const boundChannel = requested || null;
    if (boundChannel && !this.getChannel(boundChannel)) {
      throw Object.assign(new Error("unknown channel"), { statusCode: 400 });
    }
    if (boundChannel && !this.userHasChannel(ownerId, boundChannel)) {
      throw Object.assign(new Error("channel not available"), { statusCode: 400 });
    }
    const rawBudget = options?.budgetLimitUsd;
    const limitNano = rawBudget === undefined || rawBudget === null ? null : parsePositiveUsdToNano(rawBudget);
    const secret = `viate_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const trackedSince = limitNano === null ? null : createdAt;
    const prefix = secret.slice(0, 12);
    this.db
      .prepare(
        `INSERT INTO api_keys (
          id, name, prefix, key_hash, created_at, user_id, channel_id,
          budget_limit_nano, budget_spent_nano, budget_tracked_since
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        trimmed,
        prefix,
        this.secretHash(secret),
        createdAt,
        ownerId,
        boundChannel,
        limitNano === null ? null : sqlInteger(limitNano),
        trackedSince,
      );
    const limitUsd = limitNano === null ? null : formatUsd(limitNano);
    return {
      apiKey: {
        id,
        name: trimmed,
        prefix,
        createdAt,
        userId: ownerId,
        channelId: boundChannel,
        kind: "client",
        externalRef: null,
        ownerClientId: null,
        budgetLimitUsd: limitUsd,
        budgetSpentUsd: formatUsd(0n),
        budgetReservedUsd: formatUsd(0n),
        budgetAvailableUsd: limitUsd,
        budgetTrackedSince: trackedSince,
      },
      secret,
    };
  }

  updateApiKeyBudget(id: string, userId: string, budgetLimitUsd: string | null): StoredApiKey {
    const ownerId = userId.trim();
    const limitNano = budgetLimitUsd === null ? null : parsePositiveUsdToNano(budgetLimitUsd);
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lookup = this.db.prepare("SELECT * FROM api_keys WHERE id = ? AND user_id = ?");
      lookup.setReadBigInts(true);
      const existing = lookup.get(id, ownerId) as ApiKeyRow | undefined;
      if (!existing) {
        this.db.exec("ROLLBACK");
        throw Object.assign(new Error("api key not found"), { statusCode: 404 });
      }
      if (existing.owner_client_id !== null || existing.kind === "bot") {
        this.db.exec("ROLLBACK");
        throw Object.assign(new Error("managed key"), { statusCode: 403 });
      }
      if (limitNano === null) {
        this.db.prepare("UPDATE api_keys SET budget_limit_nano = NULL WHERE id = ?").run(id);
      } else {
        this.db
          .prepare(
            `UPDATE api_keys
             SET budget_limit_nano = ?,
                 budget_tracked_since = COALESCE(budget_tracked_since, ?)
             WHERE id = ?`,
          )
          .run(sqlInteger(limitNano), now, id);
      }
      const freshStmt = this.db.prepare(
        `SELECT k.*, COALESCE(h.reserved_nano, 0) AS budget_reserved_nano
         FROM api_keys k
         LEFT JOIN (
           SELECT api_key_id, SUM(hold_nano) AS reserved_nano
           FROM api_key_budget_holds
           GROUP BY api_key_id
         ) h ON h.api_key_id = k.id
         WHERE k.id = ?`,
      );
      freshStmt.setReadBigInts(true);
      const updated = freshStmt.get(id) as ApiKeyRow;
      this.db.exec("COMMIT");
      return this.toApiKey(updated);
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    }
  }

  verifyApiKey(secret: string | undefined): StoredApiKey | null {
    if (!secret) {
      return null;
    }
    const stmt = this.db.prepare("SELECT * FROM api_keys WHERE key_hash = ?");
    stmt.setReadBigInts(true);
    const row = stmt.get(this.secretHash(secret)) as ApiKeyRow | undefined;
    return row ? this.toApiKey(row) : null;
  }

  deleteApiKey(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare("DELETE FROM api_keys WHERE id = ?").run(id);
      if (result.changes === 0) {
        this.db.exec("ROLLBACK");
        throw Object.assign(new Error("api key not found"), { statusCode: 404 });
      }
      this.db.prepare("DELETE FROM api_key_budget_holds WHERE api_key_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    }
  }

  createBotApiKey(input: {
    name: string;
    userId: string;
    channelId: string;
    externalRef: string;
    ownerClientId: string;
  }): {
    id: string;
    prefix: string;
    key: string;
    name: string;
    channelId: string;
    kind: "bot";
    externalRef: string;
    createdAt: string;
  } {
    const trimmed = input.name.trim();
    if (!trimmed) {
      throw Object.assign(new Error("name is required"), { statusCode: 400 });
    }
    const ownerId = input.userId.trim();
    const user = ownerId ? this.getUser(ownerId) : null;
    if (!user) {
      throw Object.assign(new Error("user not found"), { statusCode: 404 });
    }
    if (user.status !== "active") {
      throw Object.assign(new Error("user disabled"), { statusCode: 403 });
    }
    const channelId = input.channelId.trim();
    if (!channelId) {
      throw Object.assign(new Error("channelId is required"), { statusCode: 400 });
    }
    if (!this.getChannel(channelId)) {
      throw Object.assign(new Error("unknown channel"), { statusCode: 400 });
    }
    if (!this.userHasChannel(ownerId, channelId)) {
      throw Object.assign(new Error("channel not available"), { statusCode: 400 });
    }
    const externalRef = input.externalRef.trim();
    if (!externalRef) {
      throw Object.assign(new Error("externalRef is required"), { statusCode: 400 });
    }
    const ownerClientId = input.ownerClientId.trim();
    if (!this.getOAuthClient(ownerClientId)) {
      throw Object.assign(new Error("oauth client not found"), { statusCode: 404 });
    }
    const secret = `viate_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const prefix = secret.slice(0, 12);
    this.db
      .prepare(
        `INSERT INTO api_keys (
          id, name, prefix, key_hash, created_at, user_id, channel_id, kind, external_ref, owner_client_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'bot', ?, ?)`,
      )
      .run(id, trimmed, prefix, this.secretHash(secret), createdAt, ownerId, channelId, externalRef, ownerClientId);
    return { id, prefix, key: secret, name: trimmed, channelId, kind: "bot", externalRef, createdAt };
  }

  listOwnedApiKeys(ownerClientId: string, kind?: "client" | "bot"): StoredApiKey[] {
    const stmt = kind
      ? this.db.prepare(
          `SELECT k.*, COALESCE(h.reserved_nano, 0) AS budget_reserved_nano
           FROM api_keys k
           LEFT JOIN (
             SELECT api_key_id, SUM(hold_nano) AS reserved_nano
             FROM api_key_budget_holds
             GROUP BY api_key_id
           ) h ON h.api_key_id = k.id
           WHERE k.owner_client_id = ? AND k.kind = ?
           ORDER BY k.created_at DESC, k.id DESC`,
        )
      : this.db.prepare(
          `SELECT k.*, COALESCE(h.reserved_nano, 0) AS budget_reserved_nano
           FROM api_keys k
           LEFT JOIN (
             SELECT api_key_id, SUM(hold_nano) AS reserved_nano
             FROM api_key_budget_holds
             GROUP BY api_key_id
           ) h ON h.api_key_id = k.id
           WHERE k.owner_client_id = ?
           ORDER BY k.created_at DESC, k.id DESC`,
        );
    stmt.setReadBigInts(true);
    const rows = (kind ? stmt.all(ownerClientId, kind) : stmt.all(ownerClientId)) as ApiKeyRow[];
    return rows.map((row) => this.toApiKey(row));
  }

  deleteOwnedApiKey(id: string, ownerClientId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare("DELETE FROM api_keys WHERE id = ? AND owner_client_id = ?")
        .run(id, ownerClientId);
      if (result.changes === 0) {
        this.db.exec("ROLLBACK");
        throw Object.assign(new Error("api key not found"), { statusCode: 404 });
      }
      this.db.prepare("DELETE FROM api_key_budget_holds WHERE api_key_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    }
  }

  listUsersPage(limit: number, cursor?: { createdAt: string; id: string } | null): {
    users: GatewayUser[];
    nextCursor: { createdAt: string; id: string } | null;
  } {
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM users
               WHERE created_at < ? OR (created_at = ? AND id < ?)
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(cursor.createdAt, cursor.createdAt, cursor.id, limit + 1)
        : this.db.prepare("SELECT * FROM users ORDER BY created_at DESC, id DESC LIMIT ?").all(limit + 1)
    ) as UserRow[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      users: page.map((row) => this.toUser(row)),
      nextCursor: rows.length > limit && last ? { createdAt: last.created_at, id: last.id } : null,
    };
  }

  queryOwnedKeyUsage(input: {
    ownerClientId: string;
    keyIds: string[];
    from: string;
    to: string;
    granularity: "hour" | "day";
  }): OwnedKeyUsageBucket[] {
    if (input.keyIds.length === 0) {
      return [];
    }
    const requested = input.keyIds.map(() => "?").join(", ");
    const owned = this.db
      .prepare(`SELECT id FROM api_keys WHERE owner_client_id = ? AND id IN (${requested})`)
      .all(input.ownerClientId, ...input.keyIds) as Array<{ id: string }>;
    if (owned.length === 0) {
      return [];
    }
    const ids = owned.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");
    const bucketExpr =
      input.granularity === "hour"
        ? "substr(l.started_at, 1, 13) || ':00:00.000Z'"
        : "substr(l.started_at, 1, 10) || 'T00:00:00.000Z'";
    const rows = this.db
      .prepare(
        `SELECT l.api_key_id AS key_id,
                ${bucketExpr} AS bucket,
                COUNT(*) AS requests,
                COALESCE(SUM(l.input_tokens), 0) AS input_tokens,
                COALESCE(SUM(l.output_tokens), 0) AS output_tokens,
                COALESCE(SUM(l.cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(l.cache_write_tokens), 0) AS cache_write_tokens,
                COALESCE(SUM(-t.delta), 0) AS cost_nano
         FROM request_logs l
         LEFT JOIN token_ledger t ON t.request_id = l.id
         WHERE l.api_key_id IN (${placeholders})
           AND l.started_at >= ?
           AND l.started_at < ?
         GROUP BY l.api_key_id, bucket
         ORDER BY bucket ASC, l.api_key_id ASC`,
      )
      .all(...ids, input.from, input.to) as Array<{
      key_id: string;
      bucket: string;
      requests: number | bigint;
      input_tokens: number | bigint;
      output_tokens: number | bigint;
      cache_read_tokens: number | bigint;
      cache_write_tokens: number | bigint;
      cost_nano: number | bigint | null;
    }>;
    return rows.map((row) => ({
      keyId: row.key_id,
      bucket: row.bucket,
      requests: numberFrom(row.requests),
      inputTokens: numberFrom(row.input_tokens),
      outputTokens: numberFrom(row.output_tokens),
      cacheReadTokens: numberFrom(row.cache_read_tokens),
      cacheWriteTokens: numberFrom(row.cache_write_tokens),
      costUsd: formatUsd(asNano(row.cost_nano)),
    }));
  }

  createOAuthClient(input: {
    name: string;
    redirectUris: string[];
    scopes: string[];
    allowHttpRedirects: boolean;
    firstParty?: boolean;
  }): { client: OAuthClient; secret: string } {
    const name = input.name.trim();
    if (!name) {
      throw Object.assign(new Error("name is required"), { statusCode: 400 });
    }
    const secret = `vcs_${randomBytes(32).toString("base64url")}`;
    const id = `vc_${randomBytes(24).toString("base64url")}`;
    const createdAt = new Date().toISOString();
    const firstParty = input.firstParty === false ? 0 : 1;
    this.db
      .prepare(
        `INSERT INTO oauth_clients (
          id, name, secret_hash, redirect_uris, scopes, first_party, allow_http_redirects, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        this.secretHash(secret),
        JSON.stringify(input.redirectUris),
        JSON.stringify(input.scopes),
        firstParty,
        input.allowHttpRedirects ? 1 : 0,
        createdAt,
      );
    const client = this.getOAuthClient(id);
    if (!client) {
      throw Object.assign(new Error("oauth client not found"), { statusCode: 404 });
    }
    return { client, secret };
  }

  listOAuthClients(): OAuthClient[] {
    const rows = this.db
      .prepare("SELECT * FROM oauth_clients ORDER BY created_at ASC, id ASC")
      .all() as OAuthClientRow[];
    return rows.map((row) => this.toOAuthClient(row));
  }

  getOAuthClient(id: string): OAuthClient | null {
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as OAuthClientRow | undefined;
    return row ? this.toOAuthClient(row) : null;
  }

  verifyOAuthClient(id: string, secret: string): OAuthClient | null {
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as OAuthClientRow | undefined;
    if (!row || !secretMatches(this.secretHash(secret), row.secret_hash)) {
      return null;
    }
    return this.toOAuthClient(row);
  }

  updateOAuthClient(
    id: string,
    patch: { name?: string; redirectUris?: string[]; scopes?: string[]; allowHttpRedirects?: boolean },
  ): OAuthClient {
    const current = this.requireOAuthClientRow(id);
    const name = patch.name === undefined ? current.name : patch.name.trim();
    if (!name) {
      throw Object.assign(new Error("name is required"), { statusCode: 400 });
    }
    const redirectUris = patch.redirectUris ?? parseJsonStringArray(current.redirect_uris);
    const scopes = patch.scopes ?? parseJsonStringArray(current.scopes);
    const allowHttp = patch.allowHttpRedirects === undefined ? current.allow_http_redirects === 1 : patch.allowHttpRedirects;
    this.db
      .prepare(
        "UPDATE oauth_clients SET name = ?, redirect_uris = ?, scopes = ?, allow_http_redirects = ? WHERE id = ?",
      )
      .run(name, JSON.stringify(redirectUris), JSON.stringify(scopes), allowHttp ? 1 : 0, id);
    return this.toOAuthClient(this.requireOAuthClientRow(id));
  }

  rotateOAuthClientSecret(id: string): { client: OAuthClient; secret: string } {
    this.requireOAuthClientRow(id);
    const secret = `vcs_${randomBytes(32).toString("base64url")}`;
    this.db.prepare("UPDATE oauth_clients SET secret_hash = ? WHERE id = ?").run(this.secretHash(secret), id);
    return { client: this.toOAuthClient(this.requireOAuthClientRow(id)), secret };
  }

  deleteOAuthClient(id: string): void {
    this.requireOAuthClientRow(id);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE api_keys SET owner_client_id = NULL WHERE owner_client_id = ?").run(id);
      this.db.prepare("DELETE FROM oauth_clients WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createAuthorizationCode(input: {
    clientId: string;
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    scope: string;
    nonce: string | null;
    authTime: number;
  }): string {
    const code = `vac_${randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    this.db
      .prepare(
        `INSERT INTO oauth_codes (
          code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at, used_at, nonce, auth_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        this.secretHash(code),
        input.clientId,
        input.userId,
        input.redirectUri,
        input.codeChallenge,
        input.scope,
        expiresAt,
        input.nonce,
        input.authTime,
      );
    return code;
  }

  exchangeAuthorizationCode(input: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): ({ ok: true } & ExchangedAuthorizationCode) | { ok: false; error: "invalid_grant"; description: string } {
    const codeHash = this.secretHash(input.code);
    const now = new Date();
    const nowIso = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(codeHash) as OAuthCodeRow | undefined;
      if (!row || row.client_id !== input.clientId) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "authorization code is invalid" };
      }
      if (row.used_at) {
        this.revokeTokenFamily(codeHash, nowIso);
        this.db.exec("COMMIT");
        return { ok: false, error: "invalid_grant", description: "authorization code replayed" };
      }
      if (row.expires_at <= nowIso) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "authorization code expired" };
      }
      if (row.redirect_uri !== input.redirectUri) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "redirect_uri mismatch" };
      }
      const challenge = pkceS256(input.codeVerifier);
      if (!challenge || !secretMatches(challenge, row.code_challenge)) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "code verifier mismatch" };
      }
      const user = this.getUser(row.user_id);
      if (!user || user.status !== "active") {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "user inactive" };
      }
      const marked = this.db
        .prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
        .run(nowIso, codeHash);
      if (Number(marked.changes) !== 1) {
        this.revokeTokenFamily(codeHash, nowIso);
        this.db.exec("COMMIT");
        return { ok: false, error: "invalid_grant", description: "authorization code replayed" };
      }
      const grant = this.insertTokenPair({
        clientId: row.client_id,
        userId: row.user_id,
        scope: row.scope,
        familyId: codeHash,
        now,
        refresh: true,
      });
      this.db.exec("COMMIT");
      return {
        ok: true,
        grant,
        clientId: row.client_id,
        userId: user.id,
        email: user.email,
        name: user.name,
        scope: row.scope,
        nonce: typeof row.nonce === "string" && row.nonce.length > 0 ? row.nonce : null,
        authTime: unixSeconds(row.auth_time, Math.floor(now.getTime() / 1000)),
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  rotateRefreshToken(input: {
    clientId: string;
    refreshToken: string;
  }): { ok: true; grant: OAuthTokenGrant } | { ok: false; error: "invalid_grant"; description: string } {
    const tokenHash = this.secretHash(input.refreshToken);
    const now = new Date();
    const nowIso = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ?").get(tokenHash) as
        | OAuthTokenRow
        | undefined;
      if (!row || row.kind !== "refresh" || row.client_id !== input.clientId) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "refresh token is invalid" };
      }
      const user = row.user_id
        ? (this.db.prepare("SELECT status FROM users WHERE id = ?").get(row.user_id) as { status: string } | undefined)
        : undefined;
      if (!row.user_id || !user || user.status !== "active") {
        if (row.family_id) {
          this.revokeTokenFamily(row.family_id, nowIso);
        }
        this.db.exec("COMMIT");
        return { ok: false, error: "invalid_grant", description: "user inactive" };
      }
      if (row.revoked_at) {
        this.revokeTokenFamily(row.family_id, nowIso);
        this.db.exec("COMMIT");
        return { ok: false, error: "invalid_grant", description: "refresh token replayed" };
      }
      if (row.expires_at <= nowIso) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid_grant", description: "refresh token expired" };
      }
      this.db
        .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .run(nowIso, tokenHash);
      const grant = this.insertTokenPair({
        clientId: row.client_id,
        userId: row.user_id,
        scope: row.scope,
        familyId: row.family_id,
        now,
        refresh: true,
      });
      this.db.exec("COMMIT");
      return { ok: true, grant };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  issueClientCredentials(clientId: string, scope: string): OAuthTokenGrant {
    return this.insertTokenPair({
      clientId,
      userId: null,
      scope,
      familyId: crypto.randomUUID(),
      now: new Date(),
      refresh: false,
    });
  }

  revokePresentedToken(clientId: string, token: string): void {
    const tokenHash = this.secretHash(token);
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ?").get(tokenHash) as
        | OAuthTokenRow
        | undefined;
      if (!row || row.client_id !== clientId) {
        this.db.exec("ROLLBACK");
        return;
      }
      if (row.kind === "refresh") {
        this.revokeTokenFamily(row.family_id, nowIso);
      } else if (!row.revoked_at) {
        this.db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?").run(nowIso, tokenHash);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  readUserAccessToken(secret: string):
    | { status: "invalid" }
    | { status: "inactive" }
    | { status: "ok"; sub: string; email: string; name: string; userStatus: "active"; scope: string } {
    const row = secret ? this.findOAuthToken(secret) : null;
    if (!row || row.kind !== "access" || !row.user_id || row.expires_at <= new Date().toISOString()) {
      return { status: "invalid" };
    }
    const user = this.getUser(row.user_id);
    if (!user) {
      return { status: "invalid" };
    }
    if (user.status !== "active") {
      return { status: "inactive" };
    }
    if (row.revoked_at) {
      return { status: "invalid" };
    }
    return { status: "ok", sub: user.id, email: user.email, name: user.name, userStatus: user.status, scope: row.scope };
  }

  readServiceAccessToken(secret: string): { clientId: string; scope: string } | null {
    const row = secret ? this.findOAuthToken(secret) : null;
    if (!row || row.kind !== "access" || row.user_id || row.revoked_at) {
      return null;
    }
    if (row.expires_at <= new Date().toISOString()) {
      return null;
    }
    return { clientId: row.client_id, scope: row.scope };
  }

  saveVideoRequest(input: {
    requestId: string;
    connectionId: string;
    providerId: string;
    modelId: string;
    userId: string | null;
    apiKeyId: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare("DELETE FROM video_requests WHERE created_at < ?")
      .run(new Date(now - VIDEO_REQUEST_TTL_MS).toISOString());
    this.db
      .prepare(
        `INSERT INTO video_requests (request_id, connection_id, provider_id, model_id, user_id, api_key_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(request_id) DO UPDATE SET
           connection_id = excluded.connection_id,
           provider_id = excluded.provider_id,
           model_id = excluded.model_id,
           user_id = excluded.user_id,
           api_key_id = excluded.api_key_id,
           created_at = excluded.created_at`,
      )
      .run(
        input.requestId,
        input.connectionId,
        input.providerId,
        input.modelId,
        input.userId,
        input.apiKeyId,
        new Date(now).toISOString(),
      );
  }

  getVideoRequest(requestId: string): StoredVideoRequest | null {
    const row = this.db.prepare("SELECT * FROM video_requests WHERE request_id = ?").get(requestId) as
      | VideoRequestRow
      | undefined;
    if (!row) {
      return null;
    }
    return {
      requestId: row.request_id,
      connectionId: row.connection_id,
      providerId: row.provider_id,
      modelId: row.model_id,
      userId: row.user_id,
      apiKeyId: row.api_key_id,
      createdAt: row.created_at,
    };
  }

  createUser(input: { email: string; name: string; password: string }): GatewayUser {
    return this.requireUser(createUserRow(this.db, input));
  }

  listUsers(): GatewayUser[] {
    const rows = this.db.prepare("SELECT * FROM users ORDER BY created_at DESC, id DESC").all() as UserRow[];
    return rows.map((row) => this.toUser(row));
  }

  getUser(id: string): GatewayUser | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    return row ? this.toUser(row) : null;
  }

  getWebUser({ userId, passwordVersion }: WebSessionSubject): { user: GatewayUser; canAdmin: boolean } | null {
    const row = this.db.prepare(`
      SELECT users.*, EXISTS (SELECT 1 FROM admin_grants WHERE user_id = users.id) AS admin_granted
      FROM users WHERE id = ? AND password_version = ?
    `).get(userId, passwordVersion) as (UserRow & { admin_granted: number }) | undefined;
    if (!row) return null;
    return { user: this.toUser(row), canAdmin: row.status === "active" && row.admin_granted === 1 };
  }

  createWebSession(
    subject: WebSessionSubject,
    ttlMs = WEB_SESSION_TTL_MS,
    now = Date.now(),
  ): SessionRecord<WebSessionSubject> {
    const createdAtIso = new Date(now).toISOString();
    const expiresAt = now + ttlMs;
    const expiresAtIso = new Date(expiresAt).toISOString();
    const id = randomBytes(32).toString("hex");
    const csrf = randomBytes(32).toString("hex");
    this.db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(createdAtIso);
    this.db
      .prepare(
        `INSERT INTO web_sessions (
          token_hash, user_id, password_version, csrf, created_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(this.secretHash(id), subject.userId, subject.passwordVersion, csrf, createdAtIso, expiresAtIso);
    return {
      id,
      csrf,
      createdAt: now,
      expiresAt,
      subject: { userId: subject.userId, passwordVersion: subject.passwordVersion },
    };
  }

  resolveWebSession(
    token: string | undefined,
    now = Date.now(),
  ): { user: GatewayUser; canAdmin: boolean; session: SessionRecord<WebSessionSubject> } | null {
    if (!token) return null;
    const tokenHash = this.secretHash(token);
    const nowIso = new Date(now).toISOString();
    const row = this.db
      .prepare(`
        SELECT
          s.user_id,
          s.password_version AS session_password_version,
          s.csrf,
          s.created_at AS session_created_at,
          s.expires_at AS session_expires_at,
          s.revoked_at AS session_revoked_at,
          u.id,
          u.email,
          u.name,
          u.password_hash,
          u.password_version,
          u.status,
          u.balance_nano,
          u.inflight,
          u.created_at,
          u.updated_at,
          EXISTS (SELECT 1 FROM admin_grants WHERE user_id = u.id) AS admin_granted
        FROM web_sessions s
        LEFT JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
      `)
      .get(tokenHash) as WebSessionJoinRow | undefined;
    if (!row) return null;
    if (row.session_expires_at <= nowIso) {
      this.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    if (row.id === null || row.password_version !== row.session_password_version) {
      this.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    const session: SessionRecord<WebSessionSubject> = {
      id: token,
      csrf: row.csrf,
      createdAt: Date.parse(row.session_created_at),
      expiresAt: Date.parse(row.session_expires_at),
      subject: { userId: row.user_id, passwordVersion: row.session_password_version },
    };
    const userRow = row as WebSessionJoinRow & { id: string };
    if (userRow.status !== "active") {
      return { user: this.toUser(userRow), canAdmin: false, session };
    }
    if (userRow.session_revoked_at !== null) {
      this.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    return { user: this.toUser(userRow), canAdmin: userRow.admin_granted === 1, session };
  }

  revokeWebSession(token: string | undefined): void {
    if (!token) return;
    this.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(this.secretHash(token));
  }

  hasActiveAdmin(): boolean {
    return this.db.prepare(`
      SELECT 1 FROM admin_grants JOIN users ON users.id = user_id WHERE users.status = 'active' LIMIT 1
    `).get() !== undefined;
  }

  isActiveAdmin({ userId, passwordVersion }: WebSessionSubject): boolean {
    return this.db.prepare(ACTIVE_ADMIN_SUBJECT).get(userId, passwordVersion) !== undefined;
  }

  updateUser(id: string, patch: { name?: string; status?: string; password?: string }): GatewayUser {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.requireUserRow(id);
      const name = patch.name === undefined ? row.name : normalizeName(patch.name);
      let status = row.status;
      if (patch.status !== undefined) {
        if (patch.status !== "active" && patch.status !== "disabled") {
          throw Object.assign(new Error("invalid status"), { statusCode: 400 });
        }
        status = patch.status;
      }
      const now = new Date().toISOString();
      if (patch.password !== undefined) {
        // A Web password reset must not let one operator take over another granted identity.
        // Check in the UPDATE itself so a concurrent ops grant cannot race with a reset.
        const { changes } = this.db.prepare(`
          UPDATE users SET name = ?, status = ?, password_hash = ?, password_version = password_version + 1, updated_at = ?
          WHERE id = ? AND NOT EXISTS (SELECT 1 FROM admin_grants WHERE user_id = users.id)
        `)
          .run(name, status, hashPassword(normalizePassword(patch.password)), now, id);
        if (changes === 0) {
          throw Object.assign(new Error("administrator password resets require deployment access; use your Portal to change your own password"), { statusCode: 403 });
        }
        this.db.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
      } else {
        this.db.prepare("UPDATE users SET name = ?, status = ?, updated_at = ? WHERE id = ?").run(name, status, now, id);
      }
      if (patch.status === "disabled") {
        this.db
          .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .run(now, id);
        this.db
          .prepare("UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .run(now, id);
      }
      const updated = this.requireUser(id);
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  authenticateUser(email: string, password: string): GatewayUser {
    return this.toUser(this.authenticateUserRow(email, password));
  }

  authenticateWebUser(email: string, password: string): WebSessionSubject {
    const row = this.authenticateUserRow(email, password);
    return { userId: row.id, passwordVersion: row.password_version };
  }

  private authenticateUserRow(email: string, password: string): UserRow {
    const canonical = canonicalEmail(email);
    const row = canonical
      ? (this.db.prepare("SELECT * FROM users WHERE email = ?").get(canonical) as UserRow | undefined)
      : undefined;
    const matches = verifyPassword(password, row?.password_hash ?? null);
    if (!row || !matches) {
      throw Object.assign(new Error("invalid email or password"), { statusCode: 401 });
    }
    if (row.status !== "active") {
      throw Object.assign(new Error("user disabled"), { statusCode: 403 });
    }
    return row;
  }

  changeUserPassword(id: string, currentPassword: string, newPassword: string): void {
    const row = this.requireUserRow(id);
    if (!verifyPassword(currentPassword, row.password_hash)) {
      throw Object.assign(new Error("invalid password"), { statusCode: 401 });
    }
    const nextHash = hashPassword(normalizePassword(newPassword));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { changes } = this.db.prepare(`
        UPDATE users SET password_hash = ?, password_version = password_version + 1, updated_at = ?
        WHERE id = ? AND password_version = ? AND status = 'active'
      `).run(nextHash, new Date().toISOString(), id, row.password_version);
      if (changes === 0) {
        throw Object.assign(new Error("account credentials or status changed; sign in again"), { statusCode: 409 });
      }
      this.db.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  grantUsd(userId: string, usd: string, note?: string | null): { user: GatewayUser; entry: LedgerEntry } {
    const delta = parseUsdToNano(usd);
    const cleanNote = cleanLedgerNote(note);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
      if (!row) {
        throw Object.assign(new Error("user not found"), { statusCode: 404 });
      }
      const balance = asNano(row.balance_nano);
      const balanceAfter = balance + delta;
      if (delta < 0n && balanceAfter < 0n) {
        throw Object.assign(new Error("balance cannot be negative"), { statusCode: 400 });
      }
      const now = new Date().toISOString();
      const reason = delta > 0n ? "grant" : "adjust";
      const id = crypto.randomUUID();
      this.db
        .prepare("UPDATE users SET balance_nano = ?, updated_at = ? WHERE id = ?")
        .run(sqlInteger(balanceAfter), now, userId);
      this.db
        .prepare(
          `INSERT INTO token_ledger (id, user_id, delta, balance_after, reason, request_id, note, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(id, userId, sqlInteger(delta), sqlInteger(balanceAfter), reason, cleanNote, now);
      this.db.exec("COMMIT");
      return {
        user: this.toUser({ ...row, balance_nano: sqlInteger(balanceAfter), updated_at: now }),
        entry: {
          id,
          userId,
          deltaUsd: formatUsd(delta),
          balanceAfterUsd: formatUsd(balanceAfter),
          reason,
          requestId: null,
          note: cleanNote,
          createdAt: now,
        },
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createPaymentOrder(input: {
    userId: string;
    outTradeNo: string;
    creditNano: bigint;
    moneyCents: bigint;
    currency: string;
    payType: string;
    pid: string;
    now: string;
    expiresAt: string;
  }): PaymentOrder {
    this.requireUser(input.userId);
    const id = crypto.randomUUID();
    try {
      this.db
        .prepare(
          `INSERT INTO payment_orders (
            id, user_id, out_trade_no, trade_no, status, credit_nano, money_cents, currency, pay_type, pid,
            pay_url, pay_payload, last_error, created_at, expires_at, paid_at
          ) VALUES (?, ?, ?, NULL, 'pending', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)`,
        )
        .run(
          id,
          input.userId,
          input.outTradeNo,
          sqlInteger(input.creditNano),
          sqlInteger(input.moneyCents),
          input.currency,
          input.payType,
          input.pid,
          input.now,
          input.expiresAt,
        );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw error;
      }
      throw error;
    }
    return this.requirePaymentOrder(id);
  }

  setPaymentCheckout(
    id: string,
    input: { payUrl: string | null; payPayload: string | null; tradeNo: string | null },
  ): PaymentOrder {
    this.db
      .prepare(
        `UPDATE payment_orders
         SET pay_url = ?, pay_payload = ?, trade_no = COALESCE(?, trade_no)
         WHERE id = ? AND status = 'pending'`,
      )
      .run(input.payUrl, input.payPayload, input.tradeNo, id);
    return this.requirePaymentOrder(id);
  }

  failPaymentOrder(id: string, message: string): void {
    const clean = message.replace(/[\u0000\r\n]+/g, " ").trim().slice(0, 180);
    this.db
      .prepare("UPDATE payment_orders SET status = 'failed', last_error = ? WHERE id = ? AND status = 'pending'")
      .run(clean || "payment failed", id);
  }

  getPaymentOrderForUser(id: string, userId: string): PaymentOrder | null {
    const row = this.db.prepare("SELECT * FROM payment_orders WHERE id = ? AND user_id = ?").get(id, userId) as
      | PaymentOrderRow
      | undefined;
    return row ? this.toPaymentOrder(row) : null;
  }

  listPaymentOrders(userId: string, limit = 20): PaymentOrder[] {
    const rows = this.db
      .prepare("SELECT * FROM payment_orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(userId, limit) as PaymentOrderRow[];
    return rows.map((row) => this.toPaymentOrder(row));
  }

  applyEpayNotification(input: {
    pid: string;
    tradeNo: string;
    outTradeNo: string;
    payType: string;
    moneyCents: bigint;
    tradeStatus: string;
    currency: string;
  }): { outcome: EpayApplyOutcome; order: PaymentOrder | null } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM payment_orders WHERE out_trade_no = ?").get(input.outTradeNo) as
        | PaymentOrderRow
        | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return { outcome: "unknown", order: null };
      }
      const matches =
        row.pid === input.pid &&
        row.pay_type === input.payType &&
        asNano(row.money_cents) === input.moneyCents &&
        row.currency === input.currency;
      if (!matches) {
        this.db.exec("COMMIT");
        return { outcome: "rejected", order: this.toPaymentOrder(row) };
      }
      if (input.tradeStatus !== "TRADE_SUCCESS") {
        // WAIT_* is not a terminal failure. Marking it failed stops the portal
        // from polling, so a later TRADE_SUCCESS credits while the page stays failed.
        if (row.status === "paid" || input.tradeStatus.startsWith("WAIT")) {
          this.db.exec("COMMIT");
          return { outcome: "ignored", order: this.toPaymentOrder(row) };
        }
        if (row.status !== "failed") {
          this.db
            .prepare("UPDATE payment_orders SET status = 'failed', last_error = ? WHERE id = ? AND status != 'paid'")
            .run("gateway reported a non-success status", row.id);
        }
        const failed = this.requirePaymentRow(row.id);
        this.db.exec("COMMIT");
        return { outcome: "failed", order: this.toPaymentOrder(failed) };
      }
      if (row.status === "paid") {
        if (row.trade_no && row.trade_no !== input.tradeNo) {
          this.db.exec("COMMIT");
          return { outcome: "rejected", order: this.toPaymentOrder(row) };
        }
        this.db.exec("COMMIT");
        return { outcome: "duplicate", order: this.toPaymentOrder(row) };
      }
      const now = new Date().toISOString();
      const credit = asNano(row.credit_nano);
      const updated = this.db
        .prepare(
          `UPDATE payment_orders
           SET status = 'paid', trade_no = ?, paid_at = ?, last_error = NULL
           WHERE id = ? AND status != 'paid'`,
        )
        .run(input.tradeNo, now, row.id);
      if (Number(updated.changes) !== 1) {
        const current = this.requirePaymentRow(row.id);
        this.db.exec("COMMIT");
        return { outcome: current.status === "paid" ? "duplicate" : "rejected", order: this.toPaymentOrder(current) };
      }
      const user = this.db.prepare("SELECT balance_nano FROM users WHERE id = ?").get(row.user_id) as
        | { balance_nano: number | bigint }
        | undefined;
      if (!user) {
        throw Object.assign(new Error("user not found"), { statusCode: 404 });
      }
      const balanceAfter = asNano(user.balance_nano) + credit;
      if (balanceAfter > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw Object.assign(new Error("balance overflow"), { statusCode: 500 });
      }
      this.db
        .prepare("UPDATE users SET balance_nano = ?, updated_at = ? WHERE id = ?")
        .run(sqlInteger(balanceAfter), now, row.user_id);
      this.db
        .prepare(
          `INSERT INTO token_ledger (id, user_id, delta, balance_after, reason, request_id, note, created_at)
           VALUES (?, ?, ?, ?, 'topup', ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          row.user_id,
          sqlInteger(credit),
          sqlInteger(balanceAfter),
          `pay:${row.id}`,
          `epay ${row.out_trade_no}`.slice(0, 200),
          now,
        );
      const paid = this.requirePaymentRow(row.id);
      this.db.exec("COMMIT");
      return { outcome: "paid", order: this.toPaymentOrder(paid) };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listLedger(userId: string, limit = 50): LedgerEntry[] {
    this.requireUser(userId);
    const rows = this.db
      .prepare("SELECT * FROM token_ledger WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(userId, limit) as LedgerRow[];
    return rows.map((row) => this.toLedger(row));
  }

  assertUserActive(userId: string): void {
    const row = this.db.prepare("SELECT status FROM users WHERE id = ?").get(userId) as { status: string } | undefined;
    if (!row) {
      throw Object.assign(new Error("user not found"), { statusCode: 404 });
    }
    if (row.status !== "active") {
      throw Object.assign(new Error("user disabled"), { statusCode: 403 });
    }
  }

  admitUser(
    userId: string,
    maxInflight = 20,
    reservation?: { requestId: string; holdNano: number; apiKeyId?: string },
  ): void {
    const limit = Number.isInteger(maxInflight) && maxInflight > 0 ? maxInflight : 20;
    const holdNano =
      reservation && Number.isSafeInteger(reservation.holdNano) && reservation.holdNano > 0
        ? reservation.holdNano
        : 0;
    const apiKeyId = reservation?.apiKeyId?.trim() || null;
    const now = new Date().toISOString();
    if (!apiKeyId && (!reservation || holdNano <= 0)) {
      const result = this.db
        .prepare(
          `UPDATE users SET inflight = inflight + 1, updated_at = ?
           WHERE id = ? AND status = 'active' AND balance_nano > 0 AND inflight < ?`,
        )
        .run(now, userId, limit);
      if (Number(result.changes) !== 0) {
        return;
      }
      this.throwAdmitDenied(userId, limit);
    }
    this.db.exec("BEGIN IMMEDIATE");
    let denied: "user" | "invalid_key" | "key_budget" | null = null;
    try {
      const result =
        holdNano > 0
          ? this.db
              .prepare(
                `UPDATE users
                 SET inflight = inflight + 1, balance_nano = balance_nano - ?, updated_at = ?
                 WHERE id = ? AND status = 'active' AND balance_nano > 0 AND balance_nano >= ? AND inflight < ?`,
              )
              .run(holdNano, now, userId, holdNano, limit)
          : this.db
              .prepare(
                `UPDATE users
                 SET inflight = inflight + 1, updated_at = ?
                 WHERE id = ? AND status = 'active' AND balance_nano > 0 AND inflight < ?`,
              )
              .run(now, userId, limit);
      if (Number(result.changes) === 0) {
        denied = "user";
        this.db.exec("ROLLBACK");
      } else {
        let keyTracked = false;
        if (apiKeyId) {
          const keyStmt = this.db.prepare(
            `SELECT user_id, budget_limit_nano, budget_spent_nano, budget_tracked_since
             FROM api_keys WHERE id = ?`,
          );
          keyStmt.setReadBigInts(true);
          const keyRow = keyStmt.get(apiKeyId) as
            | {
                user_id: string | null;
                budget_limit_nano: number | bigint | null;
                budget_spent_nano: number | bigint | null;
                budget_tracked_since: string | null;
              }
            | undefined;
          if (!keyRow || keyRow.user_id !== userId) {
            denied = "invalid_key";
            this.db.exec("ROLLBACK");
          } else {
            keyTracked = keyRow.budget_tracked_since !== null;
            if (keyRow.budget_limit_nano !== null) {
              const holdStmt = this.db.prepare(
                "SELECT COALESCE(SUM(hold_nano), 0) AS reserved_nano FROM api_key_budget_holds WHERE api_key_id = ?",
              );
              holdStmt.setReadBigInts(true);
              const holdRow = holdStmt.get(apiKeyId) as { reserved_nano: number | bigint | null };
              const availableNano =
                asNano(keyRow.budget_limit_nano) - asNano(keyRow.budget_spent_nano) - asNano(holdRow.reserved_nano);
              if (availableNano <= 0n || availableNano < BigInt(holdNano)) {
                denied = "key_budget";
                this.db.exec("ROLLBACK");
              }
            }
          }
        }
        if (!denied) {
          if (reservation && holdNano > 0) {
            this.db
              .prepare(
                `INSERT INTO user_balance_holds (request_id, user_id, hold_nano, created_at)
                 VALUES (?, ?, ?, ?)`,
              )
              .run(reservation.requestId, userId, holdNano, now);
          }
          if (apiKeyId && reservation && keyTracked) {
            this.db
              .prepare(
                `INSERT INTO api_key_budget_holds (request_id, api_key_id, hold_nano, created_at)
                 VALUES (?, ?, ?, ?)`,
              )
              .run(reservation.requestId, apiKeyId, holdNano, now);
          }
          this.db.exec("COMMIT");
        }
      }
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The denied path already rolled the transaction back.
      }
      throw error;
    }
    if (denied === "user") {
      this.throwAdmitDenied(userId, limit);
    }
    if (denied === "invalid_key") {
      throw Object.assign(new Error("invalid api key"), { statusCode: 401 });
    }
    if (denied === "key_budget") {
      throw Object.assign(new Error("insufficient api key budget"), { statusCode: 402 });
    }
  }

  private throwAdmitDenied(userId: string, limit: number): never {
    const row = this.db.prepare("SELECT status, inflight FROM users WHERE id = ?").get(userId) as
      | { status: string; inflight: number | bigint }
      | undefined;
    if (!row) {
      throw Object.assign(new Error("user not found"), { statusCode: 404 });
    }
    if (row.status !== "active") {
      throw Object.assign(new Error("user disabled"), { statusCode: 403 });
    }
    if (Number(row.inflight) >= limit) {
      throw Object.assign(new Error("too many requests in flight"), { statusCode: 429 });
    }
    throw Object.assign(new Error("insufficient balance"), { statusCode: 402 });
  }

  settleUsage(input: {
    userId: string;
    requestId: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    inputNanoPerMillion: number;
    outputNanoPerMillion: number;
    cacheReadNanoPerMillion?: number;
    perRequestNano?: number;
    ratioNumerator?: number;
    ratioDenominator?: number;
  }): void {
    const base = usageBaseNano(input);
    const charge = applyChannelRatio(base, input.ratioNumerator ?? 1, input.ratioDenominator ?? 1);
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = this.db
        .prepare("INSERT OR IGNORE INTO user_usage_settlements (request_id, user_id, tokens, created_at) VALUES (?, ?, ?, ?)")
        .run(input.requestId, input.userId, sqlInteger(charge), now);
      if (Number(inserted.changes) === 0) {
        this.db.exec("COMMIT");
        return;
      }
      const holdRow = this.db
        .prepare("SELECT hold_nano FROM user_balance_holds WHERE request_id = ?")
        .get(input.requestId) as { hold_nano: number | bigint } | undefined;
      if (holdRow) {
        this.db.prepare("DELETE FROM user_balance_holds WHERE request_id = ?").run(input.requestId);
      }
      const keyHoldRow = this.db
        .prepare("SELECT api_key_id FROM api_key_budget_holds WHERE request_id = ?")
        .get(input.requestId) as { api_key_id: string } | undefined;
      if (keyHoldRow) {
        this.db.prepare("DELETE FROM api_key_budget_holds WHERE request_id = ?").run(input.requestId);
        if (charge > 0n) {
          this.db
            .prepare("UPDATE api_keys SET budget_spent_nano = budget_spent_nano + ? WHERE id = ?")
            .run(sqlInteger(charge), keyHoldRow.api_key_id);
        }
      }
      const delta = charge - (holdRow ? asNano(holdRow.hold_nano) : 0n);
      this.db
        .prepare(
          `UPDATE users
           SET inflight = CASE WHEN inflight > 0 THEN inflight - 1 ELSE 0 END,
               balance_nano = balance_nano - ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(sqlInteger(delta), now, input.userId);
      if (charge > 0n) {
        const row = this.db.prepare("SELECT balance_nano FROM users WHERE id = ?").get(input.userId) as
          | { balance_nano: number | bigint }
          | undefined;
        if (row) {
          this.db
            .prepare(
              `INSERT INTO token_ledger (id, user_id, delta, balance_after, reason, request_id, note, created_at)
               VALUES (?, ?, ?, ?, 'usage', ?, NULL, ?)`,
            )
            .run(
              crypto.randomUUID(),
              input.userId,
              sqlInteger(-charge),
              sqlInteger(asNano(row.balance_nano)),
              input.requestId,
              now,
            );
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  replaceModelPrices(
    rows: Array<{
      modelId: string;
      inputNanoPerMillion: number;
      outputNanoPerMillion: number;
      cacheReadNanoPerMillion?: number;
      contextTiers?: ContextPriceTier[];
    }>,
    fetchedAt: string,
    source = "https://models.dev/api.json",
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM model_prices").run();
      const insert = this.db.prepare(
        `INSERT INTO model_prices (
           model_id, input_nano_per_million, output_nano_per_million, cache_read_nano_per_million, context_tiers, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(
          row.modelId,
          row.inputNanoPerMillion,
          row.outputNanoPerMillion,
          row.cacheReadNanoPerMillion ?? null,
          contextTiersJson(row.contextTiers),
          fetchedAt,
        );
      }
      this.db
        .prepare(
          `INSERT INTO model_price_meta (id, source, fetched_at) VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET source = excluded.source, fetched_at = excluded.fetched_at`,
        )
        .run(source, fetchedAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listModelPrices(): {
    fetchedAt: string | null;
    rows: Array<{
      modelId: string;
      inputNanoPerMillion: number;
      outputNanoPerMillion: number;
      cacheReadNanoPerMillion?: number;
      contextTiers?: ContextPriceTier[];
    }>;
  } {
    const meta = this.db.prepare("SELECT fetched_at FROM model_price_meta WHERE id = 1").get() as
      | { fetched_at: string }
      | undefined;
    const rows = this.db
      .prepare(
        `SELECT model_id, input_nano_per_million, output_nano_per_million, cache_read_nano_per_million, context_tiers
         FROM model_prices`,
      )
      .all() as ModelPriceSqlRow[];
    return {
      fetchedAt: meta?.fetched_at ?? null,
      rows: rows.map(modelPriceFromRow),
    };
  }

  listModelPriceIds(): string[] {
    const rows = this.db.prepare("SELECT model_id FROM model_prices").all() as Array<{ model_id: string }>;
    return rows.map((row) => row.model_id);
  }

  listModelPricesByIds(modelIds: readonly string[]): Array<{
    modelId: string;
    inputNanoPerMillion: number;
    outputNanoPerMillion: number;
    cacheReadNanoPerMillion?: number;
    contextTiers?: ContextPriceTier[];
  }> {
    if (modelIds.length === 0) {
      return [];
    }
    const placeholders = modelIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT model_id, input_nano_per_million, output_nano_per_million, cache_read_nano_per_million, context_tiers
         FROM model_prices
         WHERE model_id IN (${placeholders})`,
      )
      .all(...modelIds) as ModelPriceSqlRow[];
    return rows.map(modelPriceFromRow);
  }

  listModelPriceOverrides(): Array<{
    modelId: string;
    inputNanoPerMillion: number;
    outputNanoPerMillion: number;
    perRequestNano: number | null;
    updatedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT model_id, input_nano_per_million, output_nano_per_million, per_request_nano, updated_at
         FROM model_price_overrides ORDER BY model_id`,
      )
      .all() as Array<{
      model_id: string;
      input_nano_per_million: number | bigint;
      output_nano_per_million: number | bigint;
      per_request_nano: number | bigint | null;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      modelId: row.model_id,
      inputNanoPerMillion: numberFrom(row.input_nano_per_million),
      outputNanoPerMillion: numberFrom(row.output_nano_per_million),
      perRequestNano: row.per_request_nano == null ? null : numberFrom(row.per_request_nano),
      updatedAt: row.updated_at,
    }));
  }

  getModelPriceOverride(modelId: string): {
    inputNanoPerMillion: number;
    outputNanoPerMillion: number;
    perRequestNano?: number;
  } | null {
    const row = this.db
      .prepare(
        `SELECT input_nano_per_million, output_nano_per_million, per_request_nano
         FROM model_price_overrides WHERE model_id = ?`,
      )
      .get(modelId) as
      | {
          input_nano_per_million: number | bigint;
          output_nano_per_million: number | bigint;
          per_request_nano: number | bigint | null;
        }
      | undefined;
    if (!row) {
      return null;
    }
    if (row.per_request_nano != null) {
      return {
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 0,
        perRequestNano: numberFrom(row.per_request_nano),
      };
    }
    return {
      inputNanoPerMillion: numberFrom(row.input_nano_per_million),
      outputNanoPerMillion: numberFrom(row.output_nano_per_million),
    };
  }

  setModelPriceOverride(
    modelId: string,
    inputUsdPerMillion: string,
    outputUsdPerMillion: string,
    usdPerRequest?: string | null,
  ): void {
    const id = modelId.trim();
    if (!isValidModelId(id)) {
      throw Object.assign(new Error("model id is invalid"), { statusCode: 400 });
    }
    const perRequest = usdPerRequest?.trim() ? parseRateUsdToNano(usdPerRequest) : null;
    const input = perRequest == null ? parseRateUsdToNano(inputUsdPerMillion) : 0n;
    const output = perRequest == null ? parseRateUsdToNano(outputUsdPerMillion) : 0n;
    this.db
      .prepare(
        `INSERT INTO model_price_overrides (
           model_id, input_nano_per_million, output_nano_per_million, per_request_nano, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(model_id) DO UPDATE SET
           input_nano_per_million = excluded.input_nano_per_million,
           output_nano_per_million = excluded.output_nano_per_million,
           per_request_nano = excluded.per_request_nano,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        sqlInteger(input),
        sqlInteger(output),
        perRequest == null ? null : sqlInteger(perRequest),
        new Date().toISOString(),
      );
  }

  deleteModelPriceOverride(modelId: string): void {
    const result = this.db.prepare("DELETE FROM model_price_overrides WHERE model_id = ?").run(modelId);
    if (Number(result.changes) === 0) {
      throw Object.assign(new Error("model price not found"), { statusCode: 404 });
    }
  }

  usageForUser(userId: string): UserUsage {
    const user = this.requireUser(userId);
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT id, started_at, endpoint, request_model, status, input_tokens, output_tokens
         FROM request_logs
         WHERE user_id = ? AND started_at >= ?
         ORDER BY started_at DESC, id DESC
         LIMIT 50`,
      )
      .all(userId, since) as Array<{
      id: string;
      started_at: string;
      endpoint: string;
      request_model: string | null;
      status: number;
      input_tokens: number | null;
      output_tokens: number | null;
    }>;
    return {
      user,
      ledger: this.listLedger(userId, 50),
      requests: rows.map((row) => ({
        id: row.id,
        startedAt: row.started_at,
        endpoint: row.endpoint,
        requestModel: row.request_model,
        status: row.status,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
      })),
    };
  }

  addOperationLog(entry: Omit<OperationLog, "id" | "createdAt">): OperationLog {
    const createdAt = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO operation_logs (action, name, source, status, message, restart_required, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.action,
        entry.name,
        entry.source,
        entry.status,
        entry.message,
        entry.restartRequired ? 1 : 0,
        createdAt,
      );
    return {
      id: Number(result.lastInsertRowid),
      ...entry,
      createdAt,
    };
  }

  listOperationLogs(limit = 50): OperationLog[] {
    const rows = this.db
      .prepare("SELECT * FROM operation_logs ORDER BY id DESC LIMIT ?")
      .all(limit) as LogRow[];
    return rows.map((row) => ({
      id: row.id,
      action: row.action as OperationLog["action"],
      name: row.name,
      source: row.source,
      status: row.status as OperationLog["status"],
      message: row.message,
      restartRequired: row.restart_required === 1,
      createdAt: row.created_at,
    }));
  }

  insertRequestLog(record: RequestLogRecord, attempts: RequestAttemptRecord[]): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO request_logs (
            id, started_at, ended_at, duration_ms, ttfb_ms, endpoint, stream, status, outcome,
            request_model, upstream_model, provider_id, connection_id, api_key_id, api_key_prefix,
            user_id, attempt_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            usage_source, error, payload_path, payload_offset, payload_truncated
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.startedAt,
          record.endedAt,
          record.durationMs,
          record.ttfbMs,
          record.endpoint,
          record.stream ? 1 : 0,
          record.status,
          record.outcome,
          record.requestModel,
          record.upstreamModel,
          record.providerId,
          record.connectionId,
          record.apiKeyId,
          record.apiKeyPrefix,
          record.userId ?? null,
          record.attemptCount,
          record.inputTokens,
          record.outputTokens,
          record.cacheReadTokens,
          record.cacheWriteTokens,
          record.usageSource,
          record.error,
          record.payloadPath,
          record.payloadOffset,
          record.payloadTruncated ? 1 : 0,
        );
      const insertAttempt = this.db.prepare(
        `INSERT INTO request_attempts (
          request_id, seq, provider_id, connection_id, upstream_model, status, duration_ms, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const attempt of attempts) {
        insertAttempt.run(
          record.id,
          attempt.seq,
          attempt.providerId,
          attempt.connectionId,
          attempt.upstreamModel,
          attempt.status,
          attempt.durationMs,
          attempt.error,
        );
      }
      this.bumpRequestStats(record);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listRequestLogs(query: RequestLogListQuery = {}): RequestLogRecord[] {
    return this.listRequestLogPage(query).requests;
  }

  listRequestLogPage(query: RequestLogListQuery = {}): RequestLogPage {
    const { sql, params } = requestLogWhere(query);
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(`SELECT * FROM request_logs ${sql} ORDER BY started_at DESC, id DESC LIMIT ?`)
      .all(...params, limit) as RequestLogRow[];
    const requests = rows.map((row) => this.toRequestLog(row));
    const last = requests.length === limit ? requests[requests.length - 1] : undefined;
    return {
      requests,
      nextBefore: last ? `${last.startedAt}|${last.id}` : null,
    };
  }

  getRequestLog(id: string): { record: RequestLogRecord; attempts: RequestAttemptRecord[] } | null {
    const row = this.db.prepare("SELECT * FROM request_logs WHERE id = ?").get(id) as RequestLogRow | undefined;
    if (!row) {
      return null;
    }
    const attempts = this.db
      .prepare("SELECT * FROM request_attempts WHERE request_id = ? ORDER BY seq ASC")
      .all(id) as RequestAttemptRow[];
    return {
      record: this.toRequestLog(row),
      attempts: attempts.map((attempt) => ({
        seq: attempt.seq,
        providerId: attempt.provider_id,
        connectionId: attempt.connection_id,
        upstreamModel: attempt.upstream_model,
        status: attempt.status,
        durationMs: attempt.duration_ms,
        error: attempt.error,
      })),
    };
  }

  requestLogStats(window: RequestLogStatsWindow, now = Date.now()): RequestLogStats {
    const seconds = window === "1m" ? 60 : window === "5m" ? 300 : window === "1h" ? 3600 : 86400;
    const from = new Date(now - seconds * 1000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT
           CAST(strftime('%s', bucket) AS INTEGER) AS ts,
           SUM(requests) AS requests,
           SUM(errors) AS errors,
           SUM(aborted) AS aborted,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens
         FROM request_stats_minute
         WHERE bucket >= ?
         GROUP BY bucket
         ORDER BY bucket ASC`,
      )
      .all(from) as Array<{
        ts: number;
        requests: number;
        errors: number;
        aborted: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
      }>;
    const totals = {
      requests: 0,
      errors: 0,
      aborted: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const series: RequestLogStats["series"] = [];
    for (const row of rows) {
      totals.requests += row.requests;
      totals.errors += row.errors;
      totals.aborted += row.aborted;
      totals.inputTokens += row.input_tokens;
      totals.outputTokens += row.output_tokens;
      totals.cacheReadTokens += row.cache_read_tokens;
      totals.cacheWriteTokens += row.cache_write_tokens;
      series.push({
        t: row.ts * 1000,
        requests: row.requests,
        tokens: row.input_tokens + row.output_tokens,
      });
    }
    const counted = Math.max(1, seconds);
    const completed = Math.max(0, totals.requests - totals.aborted);
    return {
      window,
      qps: totals.requests / counted,
      tokenTps: (totals.inputTokens + totals.outputTokens) / counted,
      inputTps: totals.inputTokens / counted,
      outputTps: totals.outputTokens / counted,
      cacheReadTps: totals.cacheReadTokens / counted,
      errorRate: completed === 0 ? 0 : totals.errors / completed,
      requests: totals.requests,
      errors: totals.errors,
      aborted: totals.aborted,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      series,
    };
  }

  queryRequestLogStats(query: RequestLogRangeQuery): RequestLogRangeStats {
    const { sql, params } = requestLogWhere(query);
    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*) AS requests,
           COALESCE(SUM(CASE WHEN outcome NOT IN ('success', 'aborted') THEN 1 ELSE 0 END), 0) AS errors,
           COALESCE(SUM(CASE WHEN outcome = 'aborted' THEN 1 ELSE 0 END), 0) AS aborted,
           COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
           COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
           COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
           COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
           COALESCE(SUM(duration_ms), 0) AS duration_ms_sum,
           COALESCE(SUM(ttfb_ms), 0) AS ttfb_sum,
           COUNT(ttfb_ms) AS ttfb_count
         FROM request_logs ${sql}`,
      )
      .get(...params) as RequestLogAggregateRow;
    const requests = numberFrom(totals.requests);
    const errors = numberFrom(totals.errors);
    const aborted = numberFrom(totals.aborted);
    const inputTokens = numberFrom(totals.input_tokens);
    const outputTokens = numberFrom(totals.output_tokens);
    const cacheReadTokens = numberFrom(totals.cache_read_tokens);
    const cacheWriteTokens = numberFrom(totals.cache_write_tokens);
    const durationSum = numberFrom(totals.duration_ms_sum);
    const ttfbCount = numberFrom(totals.ttfb_count);
    const completed = Math.max(0, requests - aborted);
    const spanMs = Date.parse(query.to) - Date.parse(query.from);
    const minutes = !Number.isFinite(spanMs) || spanMs <= 0 ? 1 : spanMs / 60_000;
    const bucket = requestLogBucket(spanMs);
    const series = (
      this.db
        .prepare(
          `SELECT ${bucketExpression(bucket)} AS t, ${REQUEST_LOG_BREAKDOWN_COLUMNS}
           FROM request_logs ${sql}
           GROUP BY t
           ORDER BY t ASC`,
        )
        .all(...params) as RequestLogAggregateRow[]
    ).map((row) => ({ t: String(row.t), ...tokenBreakdown(row) }));
    const byModel = (
      this.db
        .prepare(
          `SELECT COALESCE(request_model, '') AS model, ${REQUEST_LOG_BREAKDOWN_COLUMNS}
           FROM request_logs ${sql}
           GROUP BY 1
           ORDER BY requests DESC, model ASC
           LIMIT 20`,
        )
        .all(...params) as RequestLogAggregateRow[]
    ).map((row) => ({ model: String(row.model), ...tokenBreakdown(row) }));
    const byConnection = (
      this.db
        .prepare(
          `SELECT
             COALESCE(connection_id, '') AS connection_id,
             COALESCE(provider_id, '') AS provider_id,
             ${REQUEST_LOG_BREAKDOWN_COLUMNS}
           FROM request_logs ${sql}
           GROUP BY 1, 2
           ORDER BY requests DESC, connection_id ASC
           LIMIT 20`,
        )
        .all(...params) as RequestLogAggregateRow[]
    ).map((row) => ({
      connectionId: String(row.connection_id),
      providerId: String(row.provider_id),
      ...tokenBreakdown(row),
    }));
    // Sum usage debits apart from the request aggregates. A ledger join there
    // would repeat token totals, and grant/topup rows are not a request cost.
    // The sum can pass Number.MAX_SAFE_INTEGER while each debit still fits.
    // node:sqlite throws ERR_OUT_OF_RANGE on that read unless bigints are on.
    const costStatement = this.db
      .prepare(
        `SELECT COALESCE(SUM(-t.delta), 0) AS cost_nano
         FROM (SELECT id FROM request_logs ${sql}) matched
         LEFT JOIN token_ledger t ON t.request_id = matched.id AND t.reason = 'usage'`,
      );
    costStatement.setReadBigInts(true);
    const cost = costStatement.get(...params) as { cost_nano: number | bigint | null };
    return {
      from: query.from,
      to: query.to,
      requests,
      errors,
      aborted,
      errorRate: completed === 0 ? 0 : errors / completed,
      rpm: requests / minutes,
      tpm: (inputTokens + outputTokens) / minutes,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      inputTpm: inputTokens / minutes,
      outputTpm: outputTokens / minutes,
      cacheReadTpm: cacheReadTokens / minutes,
      cacheWriteTpm: cacheWriteTokens / minutes,
      avgDurationMs: requests === 0 ? null : durationSum / requests,
      avgTtfbMs: ttfbCount === 0 ? null : numberFrom(totals.ttfb_sum) / ttfbCount,
      outputTps: outputTokens > 0 && durationSum > 0 ? outputTokens / (durationSum / 1000) : null,
      costUsd: formatUsd(asNano(cost.cost_nano)),
      series,
      byModel,
      byConnection,
    };
  }

  pruneRequestLogs(now = Date.now(), retentionMs = 7 * 24 * 60 * 60 * 1000): void {
    const eventCutoff = new Date(now - retentionMs).toISOString();
    const minuteCutoff = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
    this.db.prepare("DELETE FROM request_logs WHERE started_at < ?").run(eventCutoff);
    this.db.prepare("DELETE FROM request_stats_minute WHERE bucket < ?").run(minuteCutoff);
    const nowIso = new Date(now).toISOString();
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(nowIso);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(nowIso);
    this.db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(nowIso);
    this.db
      .prepare(
        `DELETE FROM web_sessions
         WHERE revoked_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM users
             WHERE users.id = web_sessions.user_id AND users.status = 'active'
           )`,
      )
      .run();
  }

  private bumpRequestStats(record: RequestLogRecord): void {
    const bucket = record.startedAt.slice(0, 16) + ":00.000Z";
    this.db
      .prepare(
        `INSERT INTO request_stats_minute (
          bucket, endpoint, request_model, provider_id, connection_id,
          requests, errors, aborted, duration_ms_sum,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(bucket, endpoint, request_model, provider_id, connection_id) DO UPDATE SET
          requests = requests + 1,
          errors = errors + excluded.errors,
          aborted = aborted + excluded.aborted,
          duration_ms_sum = duration_ms_sum + excluded.duration_ms_sum,
          input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens,
          cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens`,
      )
      .run(
        bucket,
        record.endpoint,
        record.requestModel ?? "",
        record.providerId ?? "",
        record.connectionId ?? "",
        record.outcome !== "success" && record.outcome !== "aborted" ? 1 : 0,
        record.outcome === "aborted" ? 1 : 0,
        record.durationMs,
        record.inputTokens ?? 0,
        record.outputTokens ?? 0,
        record.cacheReadTokens ?? 0,
        record.cacheWriteTokens ?? 0,
      );
  }

  private toRequestLog(row: RequestLogRow): RequestLogRecord {
    return {
      id: row.id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      durationMs: row.duration_ms,
      ttfbMs: row.ttfb_ms,
      endpoint: row.endpoint as RequestLogEndpoint,
      stream: row.stream === 1,
      status: row.status,
      outcome: row.outcome as RequestLogOutcome,
      requestModel: row.request_model,
      upstreamModel: row.upstream_model,
      providerId: row.provider_id,
      connectionId: row.connection_id,
      apiKeyId: row.api_key_id,
      apiKeyPrefix: row.api_key_prefix,
      userId: row.user_id ?? null,
      attemptCount: row.attempt_count,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      usageSource:
        row.usage_source === "parser" || row.usage_source === "estimated" ? row.usage_source : "missing",
      error: row.error,
      payloadPath: row.payload_path,
      payloadOffset: row.payload_offset,
      payloadTruncated: row.payload_truncated === 1,
    };
  }

  private toResolved(row: ConnectionRow): ResolvedConnection {
    return {
      connectionId: row.id,
      providerId: row.provider_id,
      credentials: row.credentials_enc ? (JSON.parse(decryptSecret(this.key, row.credentials_enc)) as unknown) : null,
    };
  }

  private toConnection(row: ConnectionRow): StoredConnection {
    return {
      id: row.id,
      providerId: row.provider_id,
      displayLabel: row.display_label?.trim() || row.id,
      hasCredentials: Boolean(row.credentials_enc),
      active: row.active === 1,
      keepaliveStatus: (row.keepalive_status as KeepaliveStatus) || "idle",
      keepaliveError: row.keepalive_error,
      keepaliveAt: row.keepalive_at,
      subscriptionStatus:
        row.subscription_status === "ok" ||
        row.subscription_status === "failed" ||
        row.subscription_status === "needs_reauth"
          ? row.subscription_status
          : "unknown",
      subscriptionError: row.subscription_error,
      subscriptionAt: row.subscription_at,
      subscriptionDueAt: row.subscription_due_at,
      subscriptionPlan: row.subscription_plan,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      settings: readStoredSettings(row.settings),
    };
  }

  private requireChannel(id: string): Channel {
    const channel = this.getChannel(id);
    if (!channel) {
      throw Object.assign(new Error("channel not found"), { statusCode: 404 });
    }
    return channel;
  }

  private toApiKey(row: ApiKeyRow): StoredApiKey {
    const limitNano =
      row.budget_limit_nano === null || row.budget_limit_nano === undefined ? null : asNano(row.budget_limit_nano);
    const spentNano = asNano(row.budget_spent_nano);
    const reservedNano = asNano(row.budget_reserved_nano);
    const availableNano =
      limitNano === null ? null : limitNano > spentNano + reservedNano ? limitNano - spentNano - reservedNano : 0n;
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      createdAt: row.created_at,
      userId: row.user_id ?? null,
      channelId: row.channel_id ?? null,
      kind: row.kind === "bot" ? "bot" : "client",
      externalRef: row.external_ref ?? null,
      ownerClientId: row.owner_client_id ?? null,
      budgetLimitUsd: limitNano === null ? null : formatUsd(limitNano),
      budgetSpentUsd: formatUsd(spentNano),
      budgetReservedUsd: formatUsd(reservedNano),
      budgetAvailableUsd: availableNano === null ? null : formatUsd(availableNano),
      budgetTrackedSince: row.budget_tracked_since ?? null,
    };
  }

  private secretHash(secret: string): string {
    return createHmac("sha256", this.key).update(secret).digest("hex");
  }

  private findOAuthToken(secret: string): OAuthTokenRow | null {
    const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ?").get(this.secretHash(secret)) as
      | OAuthTokenRow
      | undefined;
    return row ?? null;
  }

  private revokeTokenFamily(familyId: string, nowIso: string): void {
    this.db
      .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
      .run(nowIso, familyId);
  }

  private insertTokenPair(input: {
    clientId: string;
    userId: string | null;
    scope: string;
    familyId: string;
    now: Date;
    refresh: boolean;
  }): OAuthTokenGrant {
    const accessToken = `vat_${randomBytes(32).toString("base64url")}`;
    const createdAt = input.now.toISOString();
    const accessExpires = new Date(input.now.getTime() + 60 * 60 * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO oauth_tokens (
          token_hash, kind, client_id, user_id, scope, family_id, expires_at, revoked_at, created_at
        ) VALUES (?, 'access', ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        this.secretHash(accessToken),
        input.clientId,
        input.userId,
        input.scope,
        input.familyId,
        accessExpires,
        createdAt,
      );
    let refreshToken: string | undefined;
    if (input.refresh) {
      refreshToken = `vrt_${randomBytes(32).toString("base64url")}`;
      const refreshExpires = new Date(input.now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
      this.db
        .prepare(
          `INSERT INTO oauth_tokens (
            token_hash, kind, client_id, user_id, scope, family_id, expires_at, revoked_at, created_at
          ) VALUES (?, 'refresh', ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          this.secretHash(refreshToken),
          input.clientId,
          input.userId,
          input.scope,
          input.familyId,
          refreshExpires,
          createdAt,
        );
    }
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      expiresIn: 60 * 60,
      scope: input.scope,
    };
  }

  private toOAuthClient(row: OAuthClientRow): OAuthClient {
    return {
      id: row.id,
      name: row.name,
      redirectUris: parseJsonStringArray(row.redirect_uris),
      scopes: parseJsonStringArray(row.scopes),
      firstParty: row.first_party === 1,
      allowHttpRedirects: row.allow_http_redirects === 1,
      createdAt: row.created_at,
    };
  }

  private requireOAuthClientRow(id: string): OAuthClientRow {
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as OAuthClientRow | undefined;
    if (!row) {
      throw Object.assign(new Error("oauth client not found"), { statusCode: 404 });
    }
    return row;
  }

  private requireUser(id: string): GatewayUser {
    const user = this.getUser(id);
    if (!user) {
      throw Object.assign(new Error("user not found"), { statusCode: 404 });
    }
    return user;
  }

  private requireUserRow(id: string): UserRow {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    if (!row) {
      throw Object.assign(new Error("user not found"), { statusCode: 404 });
    }
    return row;
  }

  private toUser(row: UserRow): GatewayUser {
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      status: row.status === "disabled" ? "disabled" : "active",
      balanceUsd: formatUsd(row.balance_nano),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private requirePaymentOrder(id: string): PaymentOrder {
    return this.toPaymentOrder(this.requirePaymentRow(id));
  }

  private requirePaymentRow(id: string): PaymentOrderRow {
    const row = this.db.prepare("SELECT * FROM payment_orders WHERE id = ?").get(id) as PaymentOrderRow | undefined;
    if (!row) {
      throw Object.assign(new Error("payment not found"), { statusCode: 404 });
    }
    return row;
  }

  private toPaymentOrder(row: PaymentOrderRow): PaymentOrder {
    const status = row.status === "paid" || row.status === "failed" ? row.status : "pending";
    return {
      id: row.id,
      userId: row.user_id,
      outTradeNo: row.out_trade_no,
      tradeNo: row.trade_no,
      status,
      creditUsd: formatUsd(row.credit_nano),
      money: formatCents(asNano(row.money_cents)),
      currency: row.currency,
      payType: row.pay_type,
      pid: row.pid,
      payUrl: row.pay_url,
      payPayload: row.pay_payload,
      lastError: row.last_error,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      paidAt: row.paid_at,
    };
  }

  private toLedger(row: LedgerRow): LedgerEntry {
    const reason =
      row.reason === "grant" || row.reason === "adjust" || row.reason === "usage" || row.reason === "topup" ? row.reason : "adjust";
    return {
      id: row.id,
      userId: row.user_id,
      deltaUsd: formatUsd(row.delta),
      balanceAfterUsd: formatUsd(row.balance_after),
      reason,
      requestId: row.request_id,
      note: row.note,
      createdAt: row.created_at,
    };
  }

  private requireRow(id: string): ConnectionRow {
    const row = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as ConnectionRow | undefined;
    if (!row) {
      throw Object.assign(new Error("connection not found"), { statusCode: 404 });
    }
    return row;
  }

  private requireConnection(id: string): StoredConnection {
    const connection = this.getConnection(id);
    if (!connection) {
      throw Object.assign(new Error("connection not found"), { statusCode: 404 });
    }
    return connection;
  }
}

type ConnectionModelRow = {
  model_id: string;
  name: string;
  enabled: number;
  synced_at: string;
  context_length: number | null;
  custom: number;
  endpoint_types: string | null;
  input_modalities: string | null;
};

function readStoredEndpointTypes(raw: string | null): ProxyEndpointType[] | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = filterPublicEndpointTypes(JSON.parse(raw) as unknown);
    return parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function readStoredInputModalities(raw: string | null): ModelInputModality[] | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = normalizeInputModalities(JSON.parse(raw) as unknown);
    return parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function parseRequiredInputModalities(values: unknown): ModelInputModality[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw Object.assign(new Error("inputModalities is required"), { statusCode: 400 });
  }
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : null;
    if (trimmed === null || !(MODEL_INPUT_MODALITIES as readonly string[]).includes(trimmed)) {
      throw Object.assign(
        new Error(typeof value === "string" ? `unsupported input modality: ${value}` : "inputModalities must be strings"),
        { statusCode: 400 },
      );
    }
  }
  return normalizeInputModalities(values);
}

function aggregateInputModalities(members: PublishedMember[]): ModelInputModality[] {
  const declared = members
    .map((member) => member.inputModalities)
    .filter((modalities): modalities is ModelInputModality[] => modalities !== null && modalities.length > 0);
  if (declared.length === 0) {
    return ["text"];
  }
  const shared = declared
    .slice(1)
    .reduce((current, next) => current.filter((modality) => next.includes(modality)), declared[0]!);
  return shared.length > 0 ? shared : ["text"];
}

function isPermutation(actual: string[], expected: string[]): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  const remaining: Record<string, number> = {};
  for (const value of expected) {
    remaining[value] = (remaining[value] ?? 0) + 1;
  }
  for (const value of actual) {
    const count = remaining[value];
    if (!count) {
      return false;
    }
    remaining[value] = count - 1;
  }
  return true;
}

function migrateConnections(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
  const names: Record<string, true> = {};
  for (const column of columns) {
    names[column.name] = true;
  }
  if (names.base_url || names.api_key_enc || names.name) {
    db.exec("DELETE FROM connections");
    db.exec("DROP TABLE connections");
    db.exec(`
      CREATE TABLE connections (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        credentials_enc TEXT,
        display_label TEXT,
        active INTEGER NOT NULL DEFAULT 0,
        keepalive_status TEXT NOT NULL DEFAULT 'idle',
        keepalive_error TEXT,
        keepalive_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }
}

function migrateConnectionModels(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(connection_models)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("context_length")) {
    db.exec("ALTER TABLE connection_models ADD COLUMN context_length INTEGER");
  }
  if (!names.has("custom")) {
    db.exec("ALTER TABLE connection_models ADD COLUMN custom INTEGER NOT NULL DEFAULT 0");
  }
  if (!names.has("endpoint_types")) {
    db.exec("ALTER TABLE connection_models ADD COLUMN endpoint_types TEXT");
  }
  if (!names.has("input_modalities")) {
    db.exec("ALTER TABLE connection_models ADD COLUMN input_modalities TEXT");
  }
}

function migrateSubscription(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
  const names: Record<string, true> = {};
  for (const column of columns) {
    names[column.name] = true;
  }
  const add = (name: string, definition: string): void => {
    if (!names[name]) {
      db.exec(`ALTER TABLE connections ADD COLUMN ${definition}`);
    }
  };
  add("subscription_status", "subscription_status TEXT NOT NULL DEFAULT 'unknown'");
  add("subscription_error", "subscription_error TEXT");
  add("subscription_at", "subscription_at TEXT");
  add("subscription_due_at", "subscription_due_at TEXT");
  add("subscription_plan", "subscription_plan TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS connection_usages (
      connection_id TEXT NOT NULL,
      type TEXT NOT NULL,
      position INTEGER NOT NULL,
      group_label TEXT,
      label TEXT NOT NULL,
      unit TEXT NOT NULL,
      currency TEXT,
      used REAL,
      "limit" REAL,
      remaining REAL,
      resets_at TEXT,
      unlimited INTEGER NOT NULL DEFAULT 0,
      reported INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (connection_id, type),
      FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE CASCADE
    );
  `);
}

function migrateConnectionSettings(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "settings")) {
    db.exec("ALTER TABLE connections ADD COLUMN settings TEXT");
  }
}

function readStoredSettings(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function releaseOutstandingHolds(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      UPDATE users
      SET balance_nano = balance_nano + (
        SELECT COALESCE(SUM(hold_nano), 0) FROM user_balance_holds WHERE user_id = users.id
      );
      DELETE FROM user_balance_holds;
      DELETE FROM api_key_budget_holds;
      UPDATE users SET inflight = 0;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateApiKeyBudgets(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("budget_limit_nano")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN budget_limit_nano INTEGER");
  }
  if (!names.has("budget_spent_nano")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN budget_spent_nano INTEGER NOT NULL DEFAULT 0");
  }
  if (!names.has("budget_tracked_since")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN budget_tracked_since TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_key_budget_holds (
      request_id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      hold_nano INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS api_key_budget_holds_key ON api_key_budget_holds(api_key_id);
  `);
}

function migrateWebSessions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      password_version INTEGER NOT NULL,
      csrf TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS web_sessions_user_id ON web_sessions(user_id);
    CREATE INDEX IF NOT EXISTS web_sessions_expires_at ON web_sessions(expires_at);
  `);
}

function migrateUsers(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      password_version INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      balance_nano INTEGER NOT NULL DEFAULT 0,
      inflight INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS token_ledger (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      delta INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reason TEXT NOT NULL,
      request_id TEXT UNIQUE,
      note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS token_ledger_user_created ON token_ledger(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS user_usage_settlements (
      request_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      tokens INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_prices (
      model_id TEXT PRIMARY KEY,
      input_nano_per_million INTEGER NOT NULL,
      output_nano_per_million INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_price_overrides (
      model_id TEXT PRIMARY KEY,
      input_nano_per_million INTEGER NOT NULL,
      output_nano_per_million INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_price_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
  `);
  const userColumns = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!userColumns.some((column) => column.name === "balance_nano")) {
    db.exec("ALTER TABLE users ADD COLUMN balance_nano INTEGER NOT NULL DEFAULT 0");
  }
  if (!userColumns.some((column) => column.name === "password_version")) {
    db.exec("ALTER TABLE users ADD COLUMN password_version INTEGER NOT NULL DEFAULT 0");
  }
  const overrideColumns = db.prepare("PRAGMA table_info(model_price_overrides)").all() as Array<{ name: string }>;
  if (!overrideColumns.some((column) => column.name === "per_request_nano")) {
    db.exec("ALTER TABLE model_price_overrides ADD COLUMN per_request_nano INTEGER");
  }
  const priceColumns = db.prepare("PRAGMA table_info(model_prices)").all() as Array<{ name: string }>;
  if (!priceColumns.some((column) => column.name === "cache_read_nano_per_million")) {
    db.exec("ALTER TABLE model_prices ADD COLUMN cache_read_nano_per_million INTEGER");
  }
  if (!priceColumns.some((column) => column.name === "context_tiers")) {
    db.exec("ALTER TABLE model_prices ADD COLUMN context_tiers TEXT");
  }
  const apiKeyColumns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!apiKeyColumns.some((column) => column.name === "user_id")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN user_id TEXT REFERENCES users(id)");
  }
  db.exec("CREATE INDEX IF NOT EXISTS api_keys_user_id ON api_keys(user_id)");
  const logColumns = db.prepare("PRAGMA table_info(request_logs)").all() as Array<{ name: string }>;
  if (!logColumns.some((column) => column.name === "user_id")) {
    db.exec("ALTER TABLE request_logs ADD COLUMN user_id TEXT");
  }
    db.exec("CREATE INDEX IF NOT EXISTS request_logs_user_started ON request_logs(user_id, started_at DESC)");
    db.exec(`
      CREATE TABLE IF NOT EXISTS payment_orders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        out_trade_no TEXT NOT NULL UNIQUE,
        trade_no TEXT,
        status TEXT NOT NULL,
        credit_nano INTEGER NOT NULL,
        money_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        pay_type TEXT NOT NULL,
        pid TEXT NOT NULL,
        pay_url TEXT,
        pay_payload TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        paid_at TEXT
      );
      CREATE INDEX IF NOT EXISTS payment_orders_user_created ON payment_orders(user_id, created_at DESC);
    `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_models (
      user_id TEXT NOT NULL REFERENCES users(id),
      model_id TEXT NOT NULL,
      PRIMARY KEY (user_id, model_id)
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_providers (
      user_id TEXT NOT NULL REFERENCES users(id),
      provider_id TEXT NOT NULL,
      PRIMARY KEY (user_id, provider_id)
    );
  `);
  migrateChannels(db);
  migrateOAuth(db);
}

function migrateChannels(db: DatabaseSync): void {
  const hadChannels = Boolean(
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'channels'").get(),
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      ratio_numerator INTEGER NOT NULL,
      ratio_denominator INTEGER NOT NULL,
      model_rule TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_channels (
      user_id TEXT NOT NULL REFERENCES users(id),
      channel_id TEXT NOT NULL REFERENCES channels(id),
      PRIMARY KEY (user_id, channel_id)
    );
  `);
  const apiKeyColumns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!apiKeyColumns.some((column) => column.name === "channel_id")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN channel_id TEXT");
  }
  if (hadChannels) {
    return;
  }
  const users = db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number | bigint };
  const keys = db.prepare("SELECT COUNT(*) AS count FROM api_keys").get() as { count: number | bigint };
  if (Number(users.count) === 0 && Number(keys.count) === 0) {
    return;
  }
  const grokId = crypto.randomUUID();
  const standardId = crypto.randomUUID();
  const insert = db.prepare(
    `INSERT INTO channels (id, name, ratio_numerator, ratio_denominator, model_rule)
     VALUES (?, ?, ?, ?, ?)`,
  );
  insert.run(
    grokId,
    "Grok",
    1,
    10,
    JSON.stringify({
      kind: "match",
      providerId: "xai",
      prefix: "grok-",
      excludePrefix: "grok-imagine",
      chatOnly: true,
    }),
  );
  insert.run(standardId, "Standard", 7, 1, JSON.stringify({ kind: "all" }));
  db.prepare("INSERT INTO user_channels (user_id, channel_id) SELECT id, ? FROM users").run(grokId);
  db.prepare("UPDATE api_keys SET channel_id = ?").run(grokId);
}

function migrateOAuth(db: DatabaseSync): void {
  const apiKeyColumns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  const names = new Set(apiKeyColumns.map((column) => column.name));
  if (!names.has("kind")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'client'");
  }
  if (!names.has("external_ref")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN external_ref TEXT");
  }
  if (!names.has("owner_client_id")) {
    db.exec("ALTER TABLE api_keys ADD COLUMN owner_client_id TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      scopes TEXT NOT NULL,
      first_party INTEGER NOT NULL DEFAULT 1,
      allow_http_redirects INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      nonce TEXT,
      auth_time INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id),
      scope TEXT NOT NULL,
      family_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family_id);
  `);
  const codeColumns = db.prepare("PRAGMA table_info(oauth_codes)").all() as Array<{ name: string }>;
  const codeNames = new Set(codeColumns.map((column) => column.name));
  if (!codeNames.has("nonce")) {
    db.exec("ALTER TABLE oauth_codes ADD COLUMN nonce TEXT");
  }
  if (!codeNames.has("auth_time")) {
    db.exec("ALTER TABLE oauth_codes ADD COLUMN auth_time INTEGER");
  }
}

function parseJsonStringArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function unixSeconds(value: number | bigint | null | undefined, fallback: number): number {
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  return fallback;
}

function pkceS256(verifier: string): string | null {
  if (!PKCE_VERIFIER.test(verifier)) {
    return null;
  }
  return createHash("sha256").update(verifier).digest("base64url");
}

function secretMatches(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

function toChannel(row: ChannelRow): Channel {
  let rule: ChannelModelRule = { kind: "models", bindings: [] };
  try {
    const parsed: unknown = JSON.parse(row.model_rule);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "kind" in parsed) {
      if (parsed.kind === "all") {
        rule = { kind: "all" };
      } else if (parsed.kind === "models") {
        const bindings =
          "bindings" in parsed && Array.isArray(parsed.bindings)
            ? normalizeChannelBindings(parsed.bindings, false)
            : [];
        const unmatchedModelIds =
          "unmatchedModelIds" in parsed && Array.isArray(parsed.unmatchedModelIds)
            ? normalizeModelIds(parsed.unmatchedModelIds, false)
            : [];
        rule =
          unmatchedModelIds.length > 0
            ? { kind: "models", bindings, unmatchedModelIds }
            : { kind: "models", bindings };
      }
    }
  } catch {
    rule = { kind: "models", bindings: [] };
  }
  return {
    id: row.id,
    name: row.name,
    ratioNumerator: Number(row.ratio_numerator),
    ratioDenominator: Number(row.ratio_denominator),
    rule,
  };
}

type SubscriptionUsageRow = {
  connection_id: string;
  type: string;
  position: number;
  group_label: string | null;
  label: string;
  unit: string;
  currency: string | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resets_at: string | null;
  unlimited: number;
  reported: number;
};

function toSubscriptionUsage(row: SubscriptionUsageRow): StoredSubscriptionUsage {
  const unit: SubscriptionUnit =
    row.unit === "currency" || row.unit === "percent" || row.unit === "requests" || row.unit === "tokens"
      ? row.unit
      : "requests";
  return {
    connectionId: row.connection_id,
    type: row.type,
    position: row.position,
    group: row.group_label,
    label: row.label,
    unit,
    currency: row.currency,
    used: row.used,
    limit: row.limit,
    remaining: row.remaining,
    resetsAt: row.resets_at,
    unlimited: row.unlimited === 1,
    reported: row.reported === 1,
  };
}

type RequestLogAggregateRow = {
  t?: unknown;
  model?: unknown;
  connection_id?: unknown;
  provider_id?: unknown;
  requests: number | bigint;
  errors: number | bigint;
  aborted?: number | bigint;
  input_tokens: number | bigint;
  output_tokens: number | bigint;
  cache_read_tokens: number | bigint;
  cache_write_tokens: number | bigint;
  duration_ms_sum?: number | bigint;
  ttfb_sum?: number | bigint | null;
  ttfb_count?: number | bigint;
};

function numberFrom(value: number | bigint | null | undefined): number {
  if (typeof value === "bigint") {
    return Number(value);
  }
  return value ?? 0;
}

export function usageBaseNano(input: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  inputNanoPerMillion: number;
  outputNanoPerMillion: number;
  cacheReadNanoPerMillion?: number;
  perRequestNano?: number;
}): bigint {
  const cacheRate = input.cacheReadNanoPerMillion;
  if (typeof cacheRate !== "number" || !Number.isFinite(cacheRate) || cacheRate < 0) {
    return (
      chargeNano(input.inputTokens, input.inputNanoPerMillion) +
      chargeNano(input.outputTokens, input.outputNanoPerMillion) +
      asNano(input.perRequestNano)
    );
  }
  let inputTokens = input.inputTokens;
  let cacheTokens = 0;
  const cacheReadTokens = input.cacheReadTokens;
  if (
    Number.isInteger(input.inputTokens) &&
    input.inputTokens > 0 &&
    typeof cacheReadTokens === "number" &&
    Number.isInteger(cacheReadTokens) &&
    cacheReadTokens > 0
  ) {
    cacheTokens = Math.min(cacheReadTokens, input.inputTokens);
    inputTokens = input.inputTokens - cacheTokens;
  }
  return (
    chargeNano(inputTokens, input.inputNanoPerMillion) +
    chargeNano(cacheTokens, cacheRate) +
    chargeNano(input.outputTokens, input.outputNanoPerMillion) +
    asNano(input.perRequestNano)
  );
}

type ModelPriceSqlRow = {
  model_id: string;
  input_nano_per_million: number | bigint;
  output_nano_per_million: number | bigint;
  cache_read_nano_per_million: number | bigint | null;
  context_tiers: string | null;
};

function modelPriceFromRow(row: ModelPriceSqlRow): {
  modelId: string;
  inputNanoPerMillion: number;
  outputNanoPerMillion: number;
  cacheReadNanoPerMillion?: number;
  contextTiers?: ContextPriceTier[];
} {
  const contextTiers = contextTiersFromJson(row.context_tiers);
  return {
    modelId: row.model_id,
    inputNanoPerMillion: numberFrom(row.input_nano_per_million),
    outputNanoPerMillion: numberFrom(row.output_nano_per_million),
    ...(row.cache_read_nano_per_million == null
      ? {}
      : { cacheReadNanoPerMillion: numberFrom(row.cache_read_nano_per_million) }),
    ...(contextTiers ? { contextTiers } : {}),
  };
}

function contextTiersJson(tiers: readonly ContextPriceTier[] | undefined): string | null {
  if (!tiers?.length) {
    return null;
  }
  return JSON.stringify(
    tiers.map((tier) => ({
      atTokens: tier.atTokens,
      inputNanoPerMillion: tier.inputNanoPerMillion,
      outputNanoPerMillion: tier.outputNanoPerMillion,
      ...(tier.cacheReadNanoPerMillion != null ? { cacheReadNanoPerMillion: tier.cacheReadNanoPerMillion } : {}),
    })),
  );
}

function contextTiersFromJson(raw: string | null): ContextPriceTier[] | undefined {
  if (!raw) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const tiers: ContextPriceTier[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return undefined;
    }
    const atTokens = "atTokens" in entry ? entry.atTokens : undefined;
    const inputNanoPerMillion = "inputNanoPerMillion" in entry ? entry.inputNanoPerMillion : undefined;
    const outputNanoPerMillion = "outputNanoPerMillion" in entry ? entry.outputNanoPerMillion : undefined;
    if (!isStoredCount(atTokens) || atTokens <= 0 || !isStoredCount(inputNanoPerMillion) || !isStoredCount(outputNanoPerMillion)) {
      return undefined;
    }
    if (!("cacheReadNanoPerMillion" in entry)) {
      tiers.push({ atTokens, inputNanoPerMillion, outputNanoPerMillion });
      continue;
    }
    const cacheReadNanoPerMillion = entry.cacheReadNanoPerMillion;
    if (!isStoredCount(cacheReadNanoPerMillion)) {
      return undefined;
    }
    tiers.push({ atTokens, inputNanoPerMillion, outputNanoPerMillion, cacheReadNanoPerMillion });
  }
  return tiers.length > 0 ? tiers : undefined;
}

function isStoredCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export type WebSessionSubject = { userId: string; passwordVersion: number };

const ACTIVE_ADMIN_SUBJECT = `
  SELECT 1 FROM admin_grants JOIN users ON users.id = user_id
  WHERE users.id = ? AND users.password_version = ? AND users.status = 'active'
`;

type WebSessionJoinRow = {
  user_id: string;
  session_password_version: number;
  csrf: string;
  session_created_at: string;
  session_expires_at: string;
  session_revoked_at: string | null;
  id: string | null;
  email: string;
  name: string;
  password_hash: string;
  password_version: number;
  status: string;
  balance_nano: number | bigint;
  inflight: number | bigint;
  created_at: string;
  updated_at: string;
  admin_granted: number;
};

type UserRow = {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  password_version: number;
  status: string;
  balance_nano: number | bigint;
  inflight: number | bigint;
  created_at: string;
  updated_at: string;
};

type PaymentOrderRow = {
  id: string;
  user_id: string;
  out_trade_no: string;
  trade_no: string | null;
  status: string;
  credit_nano: number | bigint;
  money_cents: number | bigint;
  currency: string;
  pay_type: string;
  pid: string;
  pay_url: string | null;
  pay_payload: string | null;
  last_error: string | null;
  created_at: string;
  expires_at: string;
  paid_at: string | null;
};

type LedgerRow = {
  id: string;
  user_id: string;
  delta: number | bigint;
  balance_after: number | bigint;
  reason: string;
  request_id: string | null;
  note: string | null;
  created_at: string;
};

function cleanLedgerNote(note: string | null | undefined): string | null {
  if (note === undefined || note === null) {
    return null;
  }
  const trimmed = note.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 200) {
    throw Object.assign(new Error("note is too long"), { statusCode: 400 });
  }
  return trimmed;
}

const REQUEST_LOG_BREAKDOWN_COLUMNS = `
  COUNT(*) AS requests,
  COALESCE(SUM(CASE WHEN outcome NOT IN ('success', 'aborted') THEN 1 ELSE 0 END), 0) AS errors,
  COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
  COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
  COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
  COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens
`;

function tokenBreakdown(row: RequestLogAggregateRow): RequestLogTokenBreakdown {
  return {
    requests: numberFrom(row.requests),
    errors: numberFrom(row.errors),
    inputTokens: numberFrom(row.input_tokens),
    outputTokens: numberFrom(row.output_tokens),
    cacheReadTokens: numberFrom(row.cache_read_tokens),
    cacheWriteTokens: numberFrom(row.cache_write_tokens),
  };
}

function requestLogBucket(spanMs: number): "minute" | "hour" | "day" {
  if (!Number.isFinite(spanMs) || spanMs <= 2 * 60 * 60 * 1000) {
    return "minute";
  }
  if (spanMs <= 48 * 60 * 60 * 1000) {
    return "hour";
  }
  return "day";
}

function bucketExpression(bucket: "minute" | "hour" | "day"): string {
  if (bucket === "minute") {
    return "substr(started_at, 1, 16) || ':00.000Z'";
  }
  if (bucket === "hour") {
    return "substr(started_at, 1, 13) || ':00:00.000Z'";
  }
  return "substr(started_at, 1, 10) || 'T00:00:00.000Z'";
}

function requestLogWhere(query: {
  from?: string;
  to?: string;
  model?: string;
  connectionId?: string;
  providerId?: string;
  keyId?: string;
  userId?: string;
  endpoint?: string;
  outcome?: string;
  before?: string;
}): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (query.from) {
    clauses.push("started_at >= ?");
    params.push(query.from);
  }
  if (query.to) {
    clauses.push("started_at <= ?");
    params.push(query.to);
  }
  if (query.model !== undefined) {
    clauses.push("COALESCE(request_model, '') = ?");
    params.push(query.model);
  }
  if (query.connectionId !== undefined) {
    clauses.push("COALESCE(connection_id, '') = ?");
    params.push(query.connectionId);
  }
  if (query.providerId !== undefined) {
    clauses.push("COALESCE(provider_id, '') = ?");
    params.push(query.providerId);
  }
  if (query.keyId !== undefined) {
    clauses.push("COALESCE(api_key_id, '') = ?");
    params.push(query.keyId);
  }
  const userId = query.userId?.trim();
  if (userId) {
    clauses.push("user_id = ?");
    params.push(userId);
  }
  if (query.endpoint) {
    clauses.push("endpoint = ?");
    params.push(query.endpoint);
  }
  if (query.outcome) {
    clauses.push("outcome = ?");
    params.push(query.outcome);
  }
  if (query.before) {
    const split = query.before.indexOf("|");
    if (split <= 0 || split === query.before.length - 1) {
      throw Object.assign(new Error("invalid before cursor"), { statusCode: 400 });
    }
    clauses.push("(started_at < ? OR (started_at = ? AND id < ?))");
    params.push(query.before.slice(0, split), query.before.slice(0, split), query.before.slice(split + 1));
  }
  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

function toModelAlias(row: ModelAliasRow): ModelAlias {
  return {
    alias: row.alias,
    target: row.target,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function resolveAliasTargetMembers(
  target: string,
  members: PublishedMember[],
  grouped: Map<string, PublishedMember[]>,
): PublishedMember[] {
  const trimmed = target.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const providerId = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    const pinned = members.filter((member) => member.providerId === providerId && member.modelId === modelId);
    if (pinned.length > 0) {
      return pinned;
    }
  }
  return grouped.get(trimmed) ?? [];
}

function requiredAliasPart(value: string, message: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw Object.assign(new Error(message), { statusCode: 400 });
  }
  return trimmed;
}
