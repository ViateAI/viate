import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import {
  redactInstallerOutput,
  redactSource,
  type ListedPlugin,
  type PluginLoadFailure,
} from "@viateai/plugin-manager";
import type {
  AuthMethod,
  ConnectionSettingField,
  OAuthStartResult,
  ProviderHandler,
} from "@viateai/sdk";
import { buildSubscriptionViews, type SubscriptionScheduler } from "./subscription.js";
import { VIATE_DEFAULT_ENDPOINT_TYPES, type ProxyEndpointType } from "./endpoints.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  SessionStore,
  clearCookieHeader,
  cookieHeader,
  csrfEqual,
  parseCookies,
} from "./sessions.js";
import { registerOAuthClientRoutes } from "./oauth.js";
import { LoginRateLimiter } from "./rate-limit.js";
import { readRequestPayload, type RequestLogRecorder } from "./request-logs.js";
import type { ModelPriceLookup } from "./chat.js";
import { formatUsd } from "./money.js";
import { parseChannelRule } from "./channels.js";
import type {
  AdminStore,
  OperationLog,
  RequestLogListQuery,
  RequestLogOutcome,
  RequestLogRangeQuery,
  RequestLogStatsWindow,
} from "./store.js";

export type PluginOperator = {
  list(): Promise<ListedPlugin[]>;
  add(source: string): Promise<ListedPlugin[]>;
  update(name: string): Promise<ListedPlugin[]>;
  remove(name: string): Promise<ListedPlugin[]>;
};

export type AdminPluginView = {
  name: string;
  version: string;
  source: string;
  id: string | null;
  status: "active" | "pending";
  restartRequired: boolean;
  error: string | null;
  capabilities: Array<
    | "chatCompletions"
    | "listModels"
    | "embeddings"
    | "responses"
    | "responsesCompact"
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
  advertisedEndpointTypes: ProxyEndpointType[];
  connectionSettings: ConnectionSettingField[];
};

export type PluginOperationResult = {
  plugins: AdminPluginView[];
  log: OperationLog;
};

export type AdminRouteOptions = {
  enabled: boolean;
  password: string | null;
  pluginManager: PluginOperator;
  store: AdminStore;
  providers: ProviderHandler[];
  pluginFailures: PluginLoadFailure[];
  sessions?: SessionStore;
  requestLogs?: RequestLogRecorder;
  subscriptions?: SubscriptionScheduler;
  modelPrices?: ModelPriceLookup;
};

const SESSION_MAX_AGE = 12 * 60 * 60;
const CORE_TIMEOUT_MS = 10 * 60 * 1_000;
const MUTATING: Record<string, true> = {
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};

export async function registerAdminRoutes(app: FastifyInstance, options: AdminRouteOptions): Promise<void> {
  const sessions = options.sessions ?? new SessionStore();
  const limiter = new LoginRateLimiter();
  const providers = new Map(options.providers.map((provider) => [provider.id, provider]));
  const pendingOAuth = new Map<string, {
    providerId: string;
    state: string;
    session?: unknown;
  }>();

  async function exchangePendingOAuth(
    connectionId: string,
    pending: { providerId: string; state: string; session?: unknown },
    code: string | undefined,
  ) {
    const provider = providers.get(pending.providerId);
    if (!provider?.exchangeOAuth) {
      throw inputError("provider does not support OAuth callback");
    }
    const result = await provider.exchangeOAuth({
      connectionId,
      credentials: options.store.getCredentials(connectionId),
      code,
      state: pending.state,
      session: pending.session,
    });
    pendingOAuth.delete(connectionId);
    const stored = options.store.getConnection(connectionId);
    return options.store.putCredentials(
      connectionId,
      result.credentials,
      stored ? preservedOAuthLabel(stored, result.displayLabel) : result.displayLabel,
    );
  }

  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/admin")) {
      return;
    }
    if (!options.enabled || !options.password) {
      return reply.code(503).send({ error: { message: "admin management is disabled", type: "viate_error" } });
    }

    const isLogin = request.method === "POST" && request.url.split("?")[0] === "/api/admin/login";
    if (isLogin) {
      if (!sameOrigin(request)) {
        return reply.code(403).send({ error: { message: "invalid origin", type: "viate_error" } });
      }
      return;
    }

    const isOAuthCallback =
      request.method === "GET" && request.url.split("?")[0] === "/api/admin/oauth/callback";
    if (isOAuthCallback) {
      return;
    }

    const cookies = parseCookies(request.headers.cookie);
    const session = sessions.get(cookies[SESSION_COOKIE]);
    if (!session) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    if (MUTATING[request.method]) {
      if (!sameOrigin(request)) {
        return reply.code(403).send({ error: { message: "invalid origin", type: "viate_error" } });
      }
      const headerToken = headerValue(request.headers["x-viate-csrf"]);
      if (!csrfEqual(session.csrf, headerToken)) {
        return reply.code(403).send({ error: { message: "invalid csrf token", type: "viate_error" } });
      }
    }
    (request as FastifyRequest & { adminSession: typeof session }).adminSession = session;
  });

  app.post("/api/admin/login", async (request, reply) => {
    const key = request.ip || "unknown";
    const limited = limiter.consume(key);
    if (!limited.allowed) {
      reply.header("retry-after", String(limited.retryAfterSeconds));
      return reply.code(429).send({ error: { message: "too many login attempts", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    const password = typeof body.password === "string" ? body.password : "";
    if (!passwordMatches(options.password ?? "", password)) {
      return reply.code(401).send({ error: { message: "invalid password", type: "viate_error" } });
    }
    limiter.reset(key);
    const session = sessions.create();
    setSessionCookies(reply, session.id, session.csrf);
    return { ok: true, csrf: session.csrf };
  });

  app.post("/api/admin/logout", async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie);
    sessions.revoke(cookies[SESSION_COOKIE]);
    reply.header("set-cookie", [clearCookieHeader(SESSION_COOKIE), clearCookieHeader(CSRF_COOKIE)]);
    return { ok: true };
  });

  app.get("/api/admin/session", async (request) => {
    const session = (request as FastifyRequest & { adminSession: { csrf: string } }).adminSession;
    return { authenticated: true, csrf: session.csrf };
  });

  app.get("/api/admin/plugins", async () => {
    const plugins = await options.pluginManager.list();
    return { plugins: toPluginViews(plugins, options.pluginFailures, providers, options.store) };
  });

  app.get("/api/admin/logs", async () => {
    return { logs: options.store.listOperationLogs() };
  });

  app.get("/api/admin/requests", async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const parsed = parseRequestListQuery(query);
    if ("error" in parsed) {
      return reply.code(400).send({ error: { message: parsed.error, type: "viate_error" } });
    }
    const page = options.store.listRequestLogPage(parsed.query);
    return page.nextBefore ? { requests: page.requests, nextBefore: page.nextBefore } : { requests: page.requests };
  });

  app.get("/api/admin/requests/stats", async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    if (hasRequestRangeFilter(query)) {
      const parsed = parseRequestRangeQuery(query);
      if ("error" in parsed) {
        return reply.code(400).send({ error: { message: parsed.error, type: "viate_error" } });
      }
      return { stats: options.store.queryRequestLogStats(parsed.query) };
    }
    const window = query.window === "5m" || query.window === "1h" || query.window === "24h" ? query.window : "1m";
    if (window === "1m" && options.requestLogs) {
      return { stats: options.requestLogs.liveStats() };
    }
    return { stats: options.store.requestLogStats(window as RequestLogStatsWindow) };
  });

  app.get("/api/admin/requests/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = options.store.getRequestLog(id);
    if (!found) {
      return reply.code(404).send({ error: { message: "request log not found", type: "viate_error" } });
    }
    const payload = await readRequestPayload(
      options.store.dataDir,
      found.record.payloadPath,
      found.record.payloadOffset,
    );
    return { request: found.record, attempts: found.attempts, payload };
  });

  app.post("/api/admin/plugins/install", async (request, reply) => {
    const body = asRecord(request.body);
    const source = typeof body.source === "string" ? body.source.trim() : "";
    if (!source) {
      return reply.code(400).send({ error: { message: "source is required", type: "viate_error" } });
    }
    return runPluginOp(options, "add", { source });
  });

  app.post("/api/admin/plugins/update", async (request, reply) => {
    const body = asRecord(request.body);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      return reply.code(400).send({ error: { message: "name is required", type: "viate_error" } });
    }
    return runPluginOp(options, "update", { name });
  });

  app.post("/api/admin/plugins/remove", async (request, reply) => {
    const body = asRecord(request.body);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      return reply.code(400).send({ error: { message: "name is required", type: "viate_error" } });
    }
    return runPluginOp(options, "remove", { name });
  });

  app.put("/api/admin/providers/:providerId/advertised-endpoints", async (request, reply) => {
    const { providerId } = request.params as { providerId: string };
    const id = decodeURIComponent(providerId).trim();
    if (!id) {
      return reply.code(400).send({ error: { message: "providerId is required", type: "viate_error" } });
    }
    if (!providers.has(id)) {
      return reply.code(404).send({ error: { message: "provider not loaded", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    try {
      options.store.setAdvertisedEndpointTypes(id, body.advertisedEndpointTypes);
      const plugins = await options.pluginManager.list();
      return { plugins: toPluginViews(plugins, options.pluginFailures, providers, options.store) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/connections", async () => {
    return { connections: options.store.listConnections() };
  });

  app.get("/api/admin/subscriptions", async () => {
    return { subscriptions: buildSubscriptionViews(options.store, providers) };
  });

  app.post("/api/admin/connections/:id/subscription/refresh", async (request, reply) => {
    if (!options.subscriptions) {
      return reply.code(503).send({ error: { message: "subscription scheduler is unavailable", type: "viate_error" } });
    }
    const { id } = request.params as { id: string };
    try {
      return { subscription: await options.subscriptions.refresh(id) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/connections", async (request, reply) => {
    const body = asRecord(request.body);
    const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
    if (!providerId) {
      return reply.code(400).send({ error: { message: "providerId is required", type: "viate_error" } });
    }
    const provider = providers.get(providerId);
    if (!provider) {
      return reply.code(400).send({ error: { message: `provider not loaded: ${providerId}`, type: "viate_error" } });
    }
    if (body.credentials !== undefined) {
      try {
        const normalized = provider.normalizeCredentials
          ? await provider.normalizeCredentials(body.credentials)
          : { credentials: body.credentials };
        const connection = options.store.createConnection(providerId);
        const saved = options.store.putCredentials(
          connection.id,
          normalized.credentials,
          chosenDisplayLabel(body.displayLabel, normalized.displayLabel),
        );
        return { connection: saved };
      } catch (error) {
        return sendInputError(reply, error);
      }
    }
    try {
      const connection = options.store.createConnection(
        providerId,
        typeof body.displayLabel === "string" ? body.displayLabel : undefined,
      );
      return { connection };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.put("/api/admin/connections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const stored = options.store.getConnection(id);
      if (!stored) {
        return reply.code(404).send({ error: { message: "connection not found", type: "viate_error" } });
      }
      const provider = providers.get(stored.providerId);
      if (!provider) {
        return reply.code(400).send({ error: { message: `provider not loaded: ${stored.providerId}`, type: "viate_error" } });
      }
      const body = asRecord(request.body);
      if ("credentials" in body && body.credentials !== undefined) {
        const normalized = provider.normalizeCredentials
          ? await provider.normalizeCredentials(body.credentials)
          : { credentials: body.credentials };
        const connection = options.store.putCredentials(
          id,
          normalized.credentials,
          chosenDisplayLabel(body.displayLabel, normalized.displayLabel),
        );
        return { connection };
      }
      if (typeof body.displayLabel === "string") {
        return { connection: options.store.setDisplayLabel(id, body.displayLabel) };
      }
      return reply.code(400).send({ error: { message: "credentials or displayLabel is required", type: "viate_error" } });
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.put("/api/admin/connections/:id/settings", async (request, reply) => {
    const { id } = request.params as { id: string };
    const stored = options.store.getConnection(id);
    if (!stored) {
      return reply.code(404).send({ error: { message: "connection not found", type: "viate_error" } });
    }
    const provider = providers.get(stored.providerId);
    if (!provider) {
      return reply.code(400).send({ error: { message: `provider not loaded: ${stored.providerId}`, type: "viate_error" } });
    }
    const body = asRecord(request.body);
    if (!("settings" in body)) {
      return reply.code(400).send({ error: { message: "settings is required", type: "viate_error" } });
    }
    try {
      const settings = validateConnectionSettings(provider.connectionSettings, body.settings);
      return { connection: options.store.setConnectionSettings(id, settings) };
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/activate", async (request, reply) => {
    const { id } = request.params as { id: string };
    const stored = options.store.getConnection(id);
    if (!stored) {
      return reply.code(404).send({ error: { message: "connection not found", type: "viate_error" } });
    }
    if (!providers.has(stored.providerId)) {
      return reply.code(400).send({ error: { message: `provider not loaded: ${stored.providerId}`, type: "viate_error" } });
    }
    try {
      return { connection: options.store.setActive(id, true) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/deactivate", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { connection: options.store.setActive(id, false) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/oauth/start", async (request, reply) => {
    const { id } = request.params as { id: string };
    const stored = options.store.getConnection(id);
    if (!stored) {
      return reply.code(404).send({ error: { message: "connection not found", type: "viate_error" } });
    }
    const provider = providers.get(stored.providerId);
    if (!provider?.startOAuth) {
      return reply.code(400).send({ error: { message: "provider does not support OAuth", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    const input = readStringRecord(body.input);
    if (input === null) {
      return reply.code(400).send({ error: { message: "input must be an object of strings", type: "viate_error" } });
    }
    const state = crypto.randomUUID();
    const host = headerValue(request.headers.host);
    if (!host) {
      return reply.code(400).send({ error: { message: "host header is required", type: "viate_error" } });
    }
    const callbackUrl = `${request.protocol}://${host}/api/admin/oauth/callback?state=${encodeURIComponent(state)}`;
    try {
      const started = await provider.startOAuth({
        connectionId: id,
        credentials: options.store.getCredentials(id),
        ...(input ? { input } : {}),
        callbackUrl,
      });
      if (typeof body.displayLabel === "string" && body.displayLabel.trim()) {
        options.store.setDisplayLabel(id, body.displayLabel);
      }
      pendingOAuth.set(id, {
        providerId: stored.providerId,
        state,
        ...(started.session === undefined ? {} : { session: started.session }),
      });
      return publicOAuthStart(started);
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/oauth/poll", async (request, reply) => {
    const { id } = request.params as { id: string };
    const pending = pendingOAuth.get(id);
    const stored = options.store.getConnection(id);
    if (!pending || !stored) {
      return reply.code(400).send({ error: { message: "no pending OAuth flow", type: "viate_error" } });
    }
    const provider = providers.get(pending.providerId);
    if (!provider?.pollOAuth) {
      return reply.code(400).send({ error: { message: "provider does not support OAuth polling", type: "viate_error" } });
    }
    try {
      const result = await provider.pollOAuth({
        connectionId: id,
        credentials: options.store.getCredentials(id),
        session: pending.session,
      });
      if (result.type === "complete") {
        pendingOAuth.delete(id);
        const connection = options.store.putCredentials(
          id,
          result.credentials,
          preservedOAuthLabel(stored, result.displayLabel),
        );
        return { type: "complete", connection };
      }
      if (result.type === "failed") {
        pendingOAuth.delete(id);
      }
      return result;
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.get("/api/admin/oauth/callback", async (request, reply) => {
    const query = request.query as { code?: string; state?: string };
    const match = [...pendingOAuth.entries()].find(([, pending]) => pending.state === query.state);
    if (!query.state || !match) {
      return reply.code(400).send({ error: { message: "invalid OAuth state", type: "viate_error" } });
    }
    const [connectionId, pending] = match;
    try {
      await exchangePendingOAuth(connectionId, pending, query.code);
      return reply.redirect("/admin/");
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/oauth/exchange", async (request, reply) => {
    const { id } = request.params as { id: string };
    const pending = pendingOAuth.get(id);
    const stored = options.store.getConnection(id);
    if (!pending || !stored) {
      return reply.code(400).send({ error: { message: "no pending OAuth flow", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    const callback = typeof body.callback === "string" ? body.callback : "";
    let code = typeof body.code === "string" ? body.code.trim() : "";
    if (callback.trim()) {
      const parsed = parseOAuthCallback(callback);
      if (parsed?.error && !parsed.code) {
        return reply.code(400).send({ error: { message: parsed.error, type: "viate_error" } });
      }
      if (!parsed?.code) {
        return reply.code(400).send({ error: { message: "OAuth callback is missing code", type: "viate_error" } });
      }
      if (parsed.state !== pending.state) {
        return reply.code(400).send({ error: { message: "invalid OAuth state", type: "viate_error" } });
      }
      code = parsed.code;
    } else if (!code) {
      return reply.code(400).send({ error: { message: "code is required", type: "viate_error" } });
    }
    try {
      const connection = await exchangePendingOAuth(id, pending, code);
      return { connection };
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.delete("/api/admin/connections/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      if (unconfiguredOnly(request.query)) {
        const stored = options.store.getConnection(id);
        if (!stored || stored.hasCredentials) {
          return { ok: true };
        }
      }
      options.store.deleteConnection(id);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/connections/:id/models", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return options.store.getConnectionModels(id);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/models/sync", async (request, reply) => {
    const { id } = request.params as { id: string };
    const stored = options.store.getConnection(id);
    if (!stored) {
      return reply.code(404).send({ error: { message: "connection not found", type: "viate_error" } });
    }
    if (!stored.hasCredentials) {
      return reply.code(400).send({ error: { message: "connection has no credentials", type: "viate_error" } });
    }
    const provider = providers.get(stored.providerId);
    if (!provider) {
      return reply.code(400).send({ error: { message: `provider not loaded: ${stored.providerId}`, type: "viate_error" } });
    }
    if (!provider.listModels) {
      return reply.code(400).send({ error: { message: "provider does not support listModels", type: "viate_error" } });
    }
    try {
      const listed = await provider.listModels(
        { headers: {}, signal: AbortSignal.timeout(CORE_TIMEOUT_MS) },
        {
          connectionId: stored.id,
          providerId: stored.providerId,
          credentials: options.store.getCredentials(id),
          settings: stored.settings ?? {},
        },
      );
      return options.store.replaceConnectionModels(
        id,
        listed.data.map((model) => ({
          id: model.id,
          name: model.name,
          context_length: model.context_length,
        })),
      );
    } catch (error) {
      return sendInputError(reply, error);
    }
  });

  app.put("/api/admin/connections/:id/models/:modelId", async (request, reply) => {
    const { id, modelId } = request.params as { id: string; modelId: string };
    const body = asRecord(request.body);
    if (typeof body.enabled !== "boolean") {
      return reply.code(400).send({ error: { message: "enabled is required", type: "viate_error" } });
    }
    try {
      return options.store.setConnectionModelEnabled(id, decodeURIComponent(modelId), body.enabled);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.patch("/api/admin/connections/:id/models", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    if (!Array.isArray(body.modelIds) || body.modelIds.some((modelId) => typeof modelId !== "string")) {
      return reply.code(400).send({ error: { message: "modelIds is required", type: "viate_error" } });
    }
    if (typeof body.enabled !== "boolean") {
      return reply.code(400).send({ error: { message: "enabled is required", type: "viate_error" } });
    }
    try {
      return options.store.setConnectionModelsEnabled(id, body.modelIds, body.enabled);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/connections/:id/models", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    if (typeof body.id !== "string") {
      return reply.code(400).send({ error: { message: "model id is required", type: "viate_error" } });
    }
    if (body.name !== undefined && typeof body.name !== "string") {
      return reply.code(400).send({ error: { message: "name must be a string", type: "viate_error" } });
    }
    try {
      return options.store.addConnectionModel(id, {
        id: body.id,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        endpointTypes: body.endpointTypes,
      });
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.put("/api/admin/connections/:id/models/:modelId/endpoints", async (request, reply) => {
    const { id, modelId } = request.params as { id: string; modelId: string };
    const body = asRecord(request.body);
    try {
      return options.store.setConnectionModelEndpointTypes(id, decodeURIComponent(modelId), body.endpointTypes);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.delete("/api/admin/connections/:id/models/:modelId", async (request, reply) => {
    const { id, modelId } = request.params as { id: string; modelId: string };
    try {
      return options.store.deleteConnectionModel(id, decodeURIComponent(modelId));
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/published-models", async () => {
    return { models: options.store.listAdminPublishedModels() };
  });

  app.put("/api/admin/published-models/:modelId/providers", async (request, reply) => {
    const { modelId } = request.params as { modelId: string };
    const body = asRecord(request.body);
    const providerIds = Array.isArray(body.providerIds)
      ? body.providerIds.filter((id): id is string => typeof id === "string").map((id) => id.trim()).filter(Boolean)
      : null;
    if (!providerIds || !Array.isArray(body.providerIds) || providerIds.length !== body.providerIds.length) {
      return reply.code(400).send({ error: { message: "providerIds is required", type: "viate_error" } });
    }
    try {
      return {
        models: options.store.setPublishedModelProviders(
          decodeURIComponent(modelId),
          providerIds,
        ),
      };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/api-keys", async () => {
    return { apiKeys: options.store.listApiKeys() };
  });

  app.delete("/api/admin/api-keys/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      options.store.deleteApiKey(id);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/users", async (request, reply) => {
    const body = asRecord(request.body);
    try {
      const user = options.store.createUser({
        email: typeof body.email === "string" ? body.email : "",
        name: typeof body.name === "string" ? body.name : "",
        password: typeof body.password === "string" ? body.password : "",
      });
      return { user };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/users", async () => {
    return { users: options.store.listUsers() };
  });

  app.patch("/api/admin/users/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    const patch: { name?: string; status?: string; password?: string } = {};
    if (body.name !== undefined) {
      if (typeof body.name !== "string") {
        return reply.code(400).send({ error: { message: "name is invalid", type: "viate_error" } });
      }
      patch.name = body.name;
    }
    if (body.status !== undefined) {
      if (typeof body.status !== "string") {
        return reply.code(400).send({ error: { message: "status is invalid", type: "viate_error" } });
      }
      patch.status = body.status;
    }
    if (body.password !== undefined) {
      if (typeof body.password !== "string") {
        return reply.code(400).send({ error: { message: "password is invalid", type: "viate_error" } });
      }
      patch.password = body.password;
    }
    try {
      return { user: options.store.updateUser(id, patch) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/admin/users/:id/balance", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    if (typeof body.usd !== "string") {
      return reply.code(400).send({ error: { message: "usd must be a non-zero decimal", type: "viate_error" } });
    }
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
      return reply.code(400).send({ error: { message: "note is invalid", type: "viate_error" } });
    }
    try {
      return options.store.grantUsd(id, body.usd, typeof body.note === "string" ? body.note : null);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/users/:id/ledger", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { ledger: options.store.listLedger(id, 50) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/channels", async () => {
    return { channels: options.store.listChannels().map((channel) => options.store.channelView(channel)) };
  });

  app.post("/api/admin/channels", async (request, reply) => {
    const body = asRecord(request.body);
    if (typeof body.name !== "string" || typeof body.ratio !== "string") {
      return reply.code(400).send({ error: { message: "name and ratio are required", type: "viate_error" } });
    }
    try {
      const channel = options.store.createChannel({
        name: body.name,
        ratio: body.ratio,
        rule: parseChannelRule(body.rule),
      });
      return { channel: options.store.channelView(channel) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.put("/api/admin/channels/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    if (typeof body.name !== "string" || typeof body.ratio !== "string") {
      return reply.code(400).send({ error: { message: "name and ratio are required", type: "viate_error" } });
    }
    try {
      const channel = options.store.updateChannel(id, {
        name: body.name,
        ratio: body.ratio,
        rule: parseChannelRule(body.rule),
      });
      return { channel: options.store.channelView(channel) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.delete("/api/admin/channels/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      options.store.deleteChannel(id);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/model-aliases", async () => {
    return { aliases: options.store.listModelAliases() };
  });

  app.put("/api/admin/model-aliases", async (request, reply) => {
    const body = asRecord(request.body);
    if (typeof body.target !== "string") {
      return reply.code(400).send({ error: { message: "target is required", type: "viate_error" } });
    }
    try {
      return { alias: options.store.upsertModelAlias(aliasFrom(request), body.target) };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.delete("/api/admin/model-aliases", async (request, reply) => {
    try {
      options.store.deleteModelAlias(aliasFrom(request));
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/users/:id/channels", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return {
        channelIds: options.store.listUserChannelIds(id),
        channels: options.store.listChannels().map((channel) => options.store.channelView(channel)),
      };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.put("/api/admin/users/:id/channels", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    if (!Array.isArray(body.channelIds)) {
      return reply.code(400).send({ error: { message: "channelIds is required", type: "viate_error" } });
    }
    try {
      const channelIds = options.store.setUserChannels(id, body.channelIds as string[]);
      return {
        channelIds,
        channels: options.store.listChannels().map((channel) => options.store.channelView(channel)),
      };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/admin/model-prices", async (request) => {
    const page = catalogPricePage(asRecord(request.query));
    const storedOverrides = options.store.listModelPriceOverrides();
    const overrides = storedOverrides.map((row) => ({
      modelId: row.modelId,
      mode: row.perRequestNano == null ? "tokens" : "request",
      inputUsdPerMillion: formatUsd(row.inputNanoPerMillion),
      outputUsdPerMillion: formatUsd(row.outputNanoPerMillion),
      usdPerRequest: row.perRequestNano == null ? null : formatUsd(row.perRequestNano),
      updatedAt: row.updatedAt,
    }));
    const overridden = new Set(storedOverrides.map((row) => row.modelId));
    const unpriced = options.store
      .listPublicCatalog()
      .data.map((model) => model.id)
      .filter((modelId) => !overridden.has(modelId) && !options.modelPrices?.lookup(modelId));
    const catalogIds = options.store.listModelPriceIds();
    const catalogIdSet = new Set(catalogIds);
    const ids = catalogIds.slice();
    for (const row of storedOverrides) {
      if (!catalogIdSet.has(row.modelId)) {
        ids.push(row.modelId);
      }
    }
    const needle = page.q.toLowerCase();
    const matched = needle.length === 0 ? ids : ids.filter((id) => id.toLowerCase().includes(needle));
    matched.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    const pageIds = matched.slice(page.offset, page.offset + page.limit);
    const hydrated = new Map(
      options.store.listModelPricesByIds(pageIds.filter((id) => catalogIdSet.has(id))).map((row) => [row.modelId, row]),
    );
    const overrideById = new Map(storedOverrides.map((row) => [row.modelId, row]));
    const prices = pageIds.flatMap((modelId) => {
      const row = hydrated.get(modelId);
      if (row) {
        return [catalogPriceJson(row, overridden.has(modelId))];
      }
      const manual = overrideById.get(modelId);
      return manual ? [catalogPriceJson(manual, true)] : [];
    });
    return {
      overrides,
      unpriced,
      prices,
      pricesTotal: matched.length,
      pricesOffset: page.offset,
      pricesLimit: page.limit,
    };
  });

  app.put("/api/admin/model-prices", async (request, reply) => {
    const body = asRecord(request.body);
    const modelId = typeof body.modelId === "string" ? body.modelId : "";
    const inputUsdPerMillion = typeof body.inputUsdPerMillion === "string" ? body.inputUsdPerMillion : "";
    const outputUsdPerMillion = typeof body.outputUsdPerMillion === "string" ? body.outputUsdPerMillion : "";
    const usdPerRequest = typeof body.usdPerRequest === "string" ? body.usdPerRequest : null;
    try {
      options.store.setModelPriceOverride(modelId, inputUsdPerMillion, outputUsdPerMillion, usdPerRequest);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.delete("/api/admin/model-prices/*", async (request, reply) => {
    const modelId = decodeURIComponent((request.params as { "*": string })["*"] ?? "");
    try {
      options.store.deleteModelPriceOverride(modelId);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  registerOAuthClientRoutes(app, options.store);
}

async function runPluginOp(
  options: AdminRouteOptions,
  action: "add" | "update" | "remove",
  input: { source?: string; name?: string },
): Promise<PluginOperationResult> {
  const source = input.source ? redactSource(input.source) : null;
  const name = input.name ?? null;
  try {
    const listed =
      action === "add"
        ? await options.pluginManager.add(input.source ?? "")
        : action === "update"
          ? await options.pluginManager.update(input.name ?? "")
          : await options.pluginManager.remove(input.name ?? "");
    const log = options.store.addOperationLog({
      action,
      name,
      source,
      status: "success",
      message: `${action} staged; restart required`,
      restartRequired: true,
    });
    return { plugins: toPluginViews(listed, options.pluginFailures, new Map(options.providers.map((provider) => [provider.id, provider])), options.store), log };
  } catch (error) {
    const message = redactInstallerOutput(error instanceof Error ? error.message : "plugin operation failed");
    const log = options.store.addOperationLog({
      action,
      name,
      source,
      status: "failure",
      message,
      restartRequired: false,
    });
    return { plugins: toPluginViews(await options.pluginManager.list(), options.pluginFailures, new Map(options.providers.map((provider) => [provider.id, provider])), options.store), log };
  }
}

function toPluginViews(
  plugins: ListedPlugin[],
  failures: PluginLoadFailure[],
  providers: Map<string, ProviderHandler>,
  store: AdminStore,
): AdminPluginView[] {
  const errors = new Map(failures.map((failure) => [failure.name, failure.error]));
  return plugins.map((plugin) => {
    const provider = plugin.id ? providers.get(plugin.id) : undefined;
    const capabilities: AdminPluginView["capabilities"] = [];
    if (provider?.chatCompletions) capabilities.push("chatCompletions");
    if (provider?.listModels) capabilities.push("listModels");
    if (provider?.embeddings) capabilities.push("embeddings");
    if (provider?.responses) capabilities.push("responses");
    if (provider?.responsesCompact) capabilities.push("responsesCompact");
    if (provider?.imageGenerations) capabilities.push("imageGenerations");
    if (provider?.imageEdits) capabilities.push("imageEdits");
    if (provider?.audioTranscriptions) capabilities.push("audioTranscriptions");
    if (provider?.audioSpeech) capabilities.push("audioSpeech");
    if (provider?.videoGenerations) capabilities.push("videoGenerations");
    if (provider?.videoEdits) capabilities.push("videoEdits");
    if (provider?.videoExtensions) capabilities.push("videoExtensions");
    if (provider?.videoResult) capabilities.push("videoResult");
    return {
      name: plugin.name,
      version: plugin.version,
      source: redactSource(plugin.source),
      id: plugin.id,
      status: plugin.status,
      restartRequired: plugin.status === "pending",
      error: errors.get(plugin.name) ?? null,
      capabilities,
      authMethods: authMethodsFor(provider),
      hasKeepalive: Boolean(provider?.keepalive),
      hasSubscription: Boolean(provider?.subscription),
      connectionSettings: provider?.connectionSettings ?? [],
      advertisedEndpointTypes: plugin.id
        ? store.getAdvertisedEndpointTypes(plugin.id)
        : [...VIATE_DEFAULT_ENDPOINT_TYPES],
    };
  });
}

function authMethodsFor(provider: ProviderHandler | undefined): AuthMethod[] {
  if (provider?.authMethods && provider.authMethods.length > 0) {
    return provider.authMethods;
  }
  const methods: AuthMethod[] = [];
  if (provider?.credentialsForm?.length) {
    methods.push({
      id: "credentials",
      label: "Credentials",
      type: "credentials",
      fields: provider.credentialsForm,
    });
  }
  if (provider?.startOAuth) {
    methods.push({ id: "oauth", label: "OAuth", type: "oauth" });
  }
  return methods;
}

function chosenDisplayLabel(explicit: unknown, normalized?: string): string | undefined {
  const fromBody = typeof explicit === "string" ? explicit.trim() : "";
  return fromBody || normalized?.trim() || undefined;
}

function preservedOAuthLabel(stored: { id: string; displayLabel: string }, suggested?: string): string | undefined {
  if (stored.displayLabel !== stored.id) return stored.displayLabel;
  const trimmed = suggested?.trim();
  return trimmed || undefined;
}

function readStringRecord(value: unknown): Record<string, string> | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string") return null;
    record[key] = entry;
  }
  return record;
}

function publicOAuthStart(started: OAuthStartResult): Omit<OAuthStartResult, "session"> {
  const { session: _, ...result } = started;
  return result;
}

function parseOAuthCallback(value: string): { code?: string; state?: string; error?: string } | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const params = callbackParams(trimmed);
  if (!params) return undefined;
  const code = params.get("code")?.trim() || undefined;
  const state = params.get("state")?.trim() || undefined;
  const error = params.get("error")?.trim() || undefined;
  if (!code && !state && !error) return undefined;
  return {
    ...(code ? { code } : {}),
    ...(state ? { state } : {}),
    ...(error ? { error } : {}),
  };
}

function callbackParams(value: string): URLSearchParams | undefined {
  try {
    return new URL(value).searchParams;
  } catch {
    const query = value.startsWith("?") ? value.slice(1) : value;
    if (!query.includes("=")) return undefined;
    return new URLSearchParams(query);
  }
}

function inputError(message: string): Error {
  const error = new Error(message) as Error & { statusCode?: number };
  error.statusCode = 400;
  return error;
}

function validateConnectionSettings(
  fields: ConnectionSettingField[] | undefined,
  value: unknown,
): Record<string, unknown> | null {
  if (value === null) {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw inputError("settings must be an object or null");
  }
  const declared = new Map((fields ?? []).map((field) => [field.key, field]));
  const settings: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const field = declared.get(key);
    if (!field) {
      throw inputError(`unknown setting: ${key}`);
    }
    if (field.kind === "boolean") {
      if (typeof entry !== "boolean") {
        throw inputError(`setting ${key} must be a boolean`);
      }
      settings[key] = entry;
      continue;
    }
    if (typeof entry !== "string" || !field.options.some((option) => option.value === entry)) {
      throw inputError(`setting ${key} is not an allowed option`);
    }
    settings[key] = entry;
  }
  return settings;
}

function passwordMatches(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function sameOrigin(request: FastifyRequest): boolean {
  const origin = headerValue(request.headers.origin);
  const host = headerValue(request.headers.host);
  if (!host) {
    return false;
  }
  const proto = headerValue(request.headers["x-forwarded-proto"]) ?? (request.protocol || "http");
  const expected = `${proto}://${host}`;
  if (origin) {
    return origin === expected;
  }
  const referer = headerValue(request.headers.referer);
  if (!referer) {
    return false;
  }
  try {
    return new URL(referer).origin === expected;
  } catch {
    return false;
  }
}

function setSessionCookies(reply: FastifyReply, sessionId: string, csrf: string): void {
  reply.header("set-cookie", [
    cookieHeader(SESSION_COOKIE, sessionId, SESSION_MAX_AGE),
    cookieHeader(CSRF_COOKIE, csrf, SESSION_MAX_AGE),
  ]);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

const CATALOG_PRICE_LIMIT_DEFAULT = 50;
const CATALOG_PRICE_LIMIT_MAX = 100;

function catalogPricePage(query: Record<string, unknown>): { q: string; offset: number; limit: number } {
  return {
    q: typeof query.q === "string" ? query.q.trim() : "",
    offset: catalogPriceOffset(query.offset),
    limit: catalogPriceLimit(query.limit),
  };
}

function catalogPriceOffset(value: unknown): number {
  if (typeof value !== "string") {
    return 0;
  }
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return 0;
  }
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function catalogPriceLimit(value: unknown): number {
  if (typeof value !== "string" || value.trim() === "") {
    return CATALOG_PRICE_LIMIT_DEFAULT;
  }
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return CATALOG_PRICE_LIMIT_DEFAULT;
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return CATALOG_PRICE_LIMIT_DEFAULT;
  }
  return Math.min(parsed, CATALOG_PRICE_LIMIT_MAX);
}

function catalogPriceJson(
  row: {
    modelId: string;
    inputNanoPerMillion: number;
    outputNanoPerMillion: number;
    cacheReadNanoPerMillion?: number;
    contextTiers?: Array<{
      atTokens: number;
      inputNanoPerMillion: number;
      outputNanoPerMillion: number;
      cacheReadNanoPerMillion?: number;
    }>;
  },
  overridden: boolean,
) {
  return {
    modelId: row.modelId,
    inputUsdPerMillion: formatUsd(row.inputNanoPerMillion),
    outputUsdPerMillion: formatUsd(row.outputNanoPerMillion),
    cacheReadUsdPerMillion: row.cacheReadNanoPerMillion == null ? null : formatUsd(row.cacheReadNanoPerMillion),
    tiers: (row.contextTiers ?? []).map((tier) => ({
      atTokens: tier.atTokens,
      inputUsdPerMillion: formatUsd(tier.inputNanoPerMillion),
      outputUsdPerMillion: formatUsd(tier.outputNanoPerMillion),
      cacheReadUsdPerMillion: tier.cacheReadNanoPerMillion == null ? null : formatUsd(tier.cacheReadNanoPerMillion),
    })),
    overridden,
  };
  }

function unconfiguredOnly(query: unknown): boolean {
  if (!query || typeof query !== "object" || !("unconfigured" in query)) return false;
  return query.unconfigured === "1";
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return value as Record<string, unknown>;
}

function aliasFrom(request: FastifyRequest): string {
  // Query values are already decoded and do not undergo path normalization.
  const { alias } = asRecord(request.query);
  if (typeof alias !== "string") {
    throw Object.assign(new Error("alias is required"), { statusCode: 400 });
  }
  return alias;
}

function sendStoreError(reply: FastifyReply, error: unknown) {
  const status = typeof error === "object" && error !== null && "statusCode" in error ? Number(error.statusCode) : 500;
  const message = error instanceof Error ? error.message : "store error";
  return reply.code(status || 500).send({ error: { message, type: "viate_error" } });
}

function sendInputError(reply: FastifyReply, error: unknown) {
  const status =
    typeof error === "object" && error !== null && "statusCode" in error
      ? Number(error.statusCode)
      : 400;
  const message = error instanceof Error ? error.message : "invalid input";
  return reply.code(status || 400).send({ error: { message, type: "viate_error" } });
}

const REQUEST_OUTCOMES: Record<string, RequestLogOutcome> = {
  success: "success",
  upstream_error: "upstream_error",
  client_error: "client_error",
  aborted: "aborted",
  timeout: "timeout",
  auth_error: "auth_error",
};

const REQUEST_ENDPOINTS: Record<string, true> = {
  "chat.completions": true,
  embeddings: true,
  responses: true,
  "responses.compact": true,
  "images.generations": true,
  "images.edits": true,
  "audio.transcriptions": true,
  "audio.speech": true,
  "videos.generations": true,
  "videos.edits": true,
  "videos.extensions": true,
  "videos.result": true,
};

function hasRequestRangeFilter(query: Record<string, string | undefined>): boolean {
  if (["model", "connectionId", "providerId", "keyId"].some((key) => query[key] !== undefined)) {
    return true;
  }
  if (query.userId?.trim()) {
    return true;
  }
  return ["from", "to", "endpoint", "outcome"].some((key) => Boolean(query[key]?.trim()));
}

function parseRequestListQuery(
  query: Record<string, string | undefined>,
): { error: string } | { query: RequestLogListQuery } {
  const outcome = checkedOutcome(query.outcome);
  if ("error" in outcome) {
    return outcome;
  }
  const endpoint = checkedEndpoint(query.endpoint);
  if ("error" in endpoint) {
    return endpoint;
  }
  const from = query.from?.trim();
  const to = query.to?.trim();
  const rangeError = checkedRange(from, to);
  if (rangeError) {
    return { error: rangeError };
  }
  const fromIso = from ? new Date(Date.parse(from)).toISOString() : undefined;
  const toIso = to ? new Date(Date.parse(to)).toISOString() : undefined;
  const before = query.before?.trim();
  if (before && !validBefore(before)) {
    return { error: "invalid before cursor" };
  }
  const limitText = query.limit?.trim();
  let limit: number | undefined;
  if (limitText) {
    limit = Number(limitText);
    if (!Number.isFinite(limit)) {
      return { error: "invalid limit" };
    }
  }
  return {
    query: {
      from: fromIso,
      to: toIso,
      ...exactFilters(query),
      endpoint: endpoint.value,
      outcome: outcome.value,
      before,
      limit,
    },
  };
}

function parseRequestRangeQuery(
  query: Record<string, string | undefined>,
): { error: string } | { query: RequestLogRangeQuery } {
  const outcome = checkedOutcome(query.outcome);
  if ("error" in outcome) {
    return outcome;
  }
  const endpoint = checkedEndpoint(query.endpoint);
  if ("error" in endpoint) {
    return endpoint;
  }
  const now = Date.now();
  const toText = query.to?.trim();
  const fromText = query.from?.trim();
  const toMs = toText ? Date.parse(toText) : now;
  if (Number.isNaN(toMs)) {
    return { error: "invalid to" };
  }
  const fromMs = fromText ? Date.parse(fromText) : toMs - 24 * 60 * 60 * 1000;
  if (Number.isNaN(fromMs)) {
    return { error: "invalid from" };
  }
  if (fromMs > toMs) {
    return { error: "from is after to" };
  }
  return {
    query: {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      ...exactFilters(query),
      endpoint: endpoint.value,
      outcome: outcome.value,
    },
  };
}

function exactFilters(query: Record<string, string | undefined>): Pick<
  RequestLogListQuery,
  "model" | "connectionId" | "providerId" | "keyId" | "userId"
> {
  const userId = query.userId?.trim();
  return {
    model: query.model === undefined ? undefined : query.model.trim(),
    connectionId: query.connectionId === undefined ? undefined : query.connectionId.trim(),
    providerId: query.providerId === undefined ? undefined : query.providerId.trim(),
    keyId: query.keyId === undefined ? undefined : query.keyId.trim(),
    userId: userId ? userId : undefined,
  };
}

function checkedOutcome(value: string | undefined): { error: string } | { value: RequestLogOutcome | undefined } {
  const outcome = value?.trim();
  if (!outcome) {
    return { value: undefined };
  }
  const known = REQUEST_OUTCOMES[outcome];
  if (!known) {
    return { error: "invalid outcome" };
  }
  return { value: known };
}

function checkedEndpoint(value: string | undefined): { error: string } | { value: string | undefined } {
  const endpoint = value?.trim();
  if (!endpoint) {
    return { value: undefined };
  }
  if (!REQUEST_ENDPOINTS[endpoint]) {
    return { error: "invalid endpoint" };
  }
  return { value: endpoint };
}

function checkedRange(from: string | undefined, to: string | undefined): string | null {
  if (from && Number.isNaN(Date.parse(from))) {
    return "invalid from";
  }
  if (to && Number.isNaN(Date.parse(to))) {
    return "invalid to";
  }
  if (from && to && Date.parse(from) > Date.parse(to)) {
    return "from is after to";
  }
  return null;
}

function validBefore(before: string): boolean {
  const split = before.indexOf("|");
  return split > 0 && split < before.length - 1 && !Number.isNaN(Date.parse(before.slice(0, split)));
}
