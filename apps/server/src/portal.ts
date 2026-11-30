import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sameOrigin } from "./admin.js";
import type { ResolvedChatDispatch } from "./chat.js";
import { LoginRateLimiter } from "./rate-limit.js";
import {
  SessionStore,
  type SessionRecord,
  clearCookieHeader,
  cookieHeader,
  csrfEqual,
  parseCookies,
} from "./sessions.js";
import type { AdminStore, GatewayUser } from "./store.js";

export const USER_COOKIE = "viate_user";
export const USER_CSRF_COOKIE = "viate_user_csrf";

const SESSION_MAX_AGE = 12 * 60 * 60;
const MUTATING: Record<string, true> = {
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};

export type PortalRouteOptions = {
  store: AdminStore;
  sessions?: SessionStore;
  loginLimiter?: LoginRateLimiter;
  dispatchChat?: ResolvedChatDispatch;
};

type PortalRequest = FastifyRequest & {
  portalUser?: GatewayUser;
  portalSession?: SessionRecord;
};

export async function registerPortalRoutes(app: FastifyInstance, options: PortalRouteOptions): Promise<void> {
  const sessions = options.sessions ?? new SessionStore();
  const limiter = options.loginLimiter ?? new LoginRateLimiter();

  app.addHook("preHandler", async (request, reply) => {
    const path = request.url.split("?")[0] ?? request.url;
    if (!path.startsWith("/api/portal")) {
      return;
    }
    const isLogin = request.method === "POST" && path === "/api/portal/login";
    if (isLogin) {
      if (!sameOrigin(request)) {
        return reply.code(403).send({ error: { message: "invalid origin", type: "viate_error" } });
      }
      return;
    }

    const cookies = parseCookies(request.headers.cookie);
    const session = sessions.get(cookies[USER_COOKIE]);
    if (!session?.subject) {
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
    const user = options.store.getUser(session.subject);
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    const isLogout = request.method === "POST" && path === "/api/portal/logout";
    if (!isLogout && user.status !== "active") {
      return reply.code(403).send({ error: { message: "user disabled", type: "viate_error" } });
    }
    const portalRequest = request as PortalRequest;
    portalRequest.portalUser = user;
    portalRequest.portalSession = session;
  });

  app.post("/api/portal/login", async (request, reply) => {
    const body = asRecord(request.body);
    const email = typeof body.email === "string" ? body.email : "";
    const password = typeof body.password === "string" ? body.password : "";
    const key = `${request.ip || "unknown"}\n${email.trim().toLowerCase()}`;
    const limited = limiter.consume(key);
    if (!limited.allowed) {
      reply.header("retry-after", String(limited.retryAfterSeconds));
      return reply.code(429).send({ error: { message: "too many login attempts", type: "viate_error" } });
    }
    try {
      const user = options.store.authenticateUser(email, password);
      limiter.reset(key);
      const session = sessions.create(user.id);
      setUserCookies(reply, session.id, session.csrf);
      return { ok: true, csrf: session.csrf, user };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.post("/api/portal/logout", async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie);
    sessions.revoke(cookies[USER_COOKIE]);
    reply.header("set-cookie", [clearCookieHeader(USER_COOKIE), clearCookieHeader(USER_CSRF_COOKIE)]);
    return { ok: true };
  });

  app.get("/api/portal/session", async (request) => {
    const portalRequest = request as PortalRequest;
    return { authenticated: true, csrf: portalRequest.portalSession?.csrf, user: portalRequest.portalUser };
  });

  app.post("/api/portal/password", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    try {
      options.store.changeUserPassword(user.id, currentPassword, newPassword);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/portal/keys", async (request) => {
    const user = (request as PortalRequest).portalUser;
    return {
      apiKeys: user
        ? options.store.listApiKeys(user.id).map((key) => ({
            id: key.id,
            name: key.name,
            prefix: key.prefix,
            createdAt: key.createdAt,
            userId: key.userId,
            channelId: key.channelId,
            kind: key.kind,
            externalRef: key.externalRef,
            managed: key.ownerClientId !== null,
          }))
        : [],
    };
  });

  app.post("/api/portal/keys", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    const name = typeof body.name === "string" ? body.name : "";
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    if (!channelId.trim()) {
      return reply.code(400).send({ error: { message: "channelId is required", type: "viate_error" } });
    }
    try {
      return options.store.createApiKey(name, user.id, channelId);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.delete("/api/portal/keys/:id", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    const { id } = request.params as { id: string };
    const key = options.store.listApiKeys(user.id).find((item) => item.id === id);
    if (!key) {
      return reply.code(404).send({ error: { message: "api key not found", type: "viate_error" } });
    }
    if (key.ownerClientId) {
      return reply.code(403).send({ error: { message: "managed key", type: "viate_error" } });
    }
    try {
      options.store.deleteApiKey(id);
      return { ok: true };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/portal/usage", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    try {
      return options.store.usageForUser(user.id);
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.get("/api/portal/channels", async (request) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return { channels: [] };
    }
    const granted = new Set(options.store.listUserChannelIds(user.id));
    return {
      channels: options.store
        .listChannels()
        .filter((channel) => granted.has(channel.id))
        .map((channel) => ({
          id: channel.id,
          name: channel.name,
          ratio: options.store.channelView(channel).ratio,
          models: options.store.listChannelCatalog(channel).data.map((model) => ({
            id: model.id,
            ...(model.name ? { name: model.name } : {}),
            endpoints: model.supported_endpoint_types,
          })),
        })),
    };
  });

  app.get<{ Querystring: { keyId?: string } }>("/api/portal/playground/models", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    if (!options.dispatchChat) {
      return reply.code(503).send({ error: { message: "playground unavailable", type: "viate_error" } });
    }
    const keyId = request.query.keyId ?? "";
    if (!keyId) {
      return reply.code(400).send({ error: { message: "keyId is required", type: "viate_error" } });
    }
    const key = options.store.listApiKeys(user.id).find((item) => item.id === keyId);
    if (!key) {
      return reply.code(404).send({ error: { message: "api key not found", type: "viate_error" } });
    }
    return options.dispatchChat(request, reply, "listModels", key);
  });

  app.post("/api/portal/playground/chat/completions", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    if (!options.dispatchChat) {
      return reply.code(503).send({ error: { message: "playground unavailable", type: "viate_error" } });
    }
    const body = asRecord(request.body);
    const keyId = typeof body.keyId === "string" ? body.keyId : "";
    const model = typeof body.model === "string" ? body.model : "";
    const messages = body.messages;
    if (!keyId) {
      return reply.code(400).send({ error: { message: "keyId is required", type: "viate_error" } });
    }
    if (!model) {
      return reply.code(400).send({ error: { message: "model is required", type: "viate_error" } });
    }
    if (!Array.isArray(messages)) {
      return reply.code(400).send({ error: { message: "messages is required", type: "viate_error" } });
    }
    const key = options.store.listApiKeys(user.id).find((item) => item.id === keyId);
    if (!key) {
      return reply.code(404).send({ error: { message: "api key not found", type: "viate_error" } });
    }
    // keyId is the portal selector. Dispatch must see the same non-streaming body /v1 would.
    request.body = { model, messages, stream: false };
    return options.dispatchChat(request, reply, "chatCompletions", key);
  });
}

function setUserCookies(reply: FastifyReply, sessionId: string, csrf: string): void {
  reply.header("set-cookie", [
    cookieHeader(USER_COOKIE, sessionId, SESSION_MAX_AGE),
    cookieHeader(USER_CSRF_COOKIE, csrf, SESSION_MAX_AGE),
  ]);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return value as Record<string, unknown>;
}

function sendStoreError(reply: FastifyReply, error: unknown) {
  const status = typeof error === "object" && error !== null && "statusCode" in error ? Number(error.statusCode) : 500;
  const message = error instanceof Error ? error.message : "store error";
  return reply.code(status || 500).send({ error: { message, type: "viate_error" } });
}

