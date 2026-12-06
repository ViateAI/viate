import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { canonicalEmail } from "./passwords.js";
import type { LoginRateLimiter } from "./rate-limit.js";
import { SessionStore, clearCookieHeader, cookieHeader, csrfEqual, parseCookies, type SessionRecord } from "./sessions.js";
import type { AdminStore, GatewayUser, WebSessionSubject } from "./store.js";

const WEB_COOKIE = "viate_web";
const SESSION_MAX_AGE = 12 * 60 * 60;

type Identity = { user: GatewayUser; canAdmin: boolean };
type WebSession = Identity & { session: SessionRecord<WebSessionSubject> };

export type WebAuth = {
  identify(request: FastifyRequest): WebSession | null;
  adminAvailable(): boolean;
};

export function registerWebAuth(
  app: FastifyInstance,
  store: AdminStore,
  limiter: LoginRateLimiter,
  hasAdminRoutes: boolean,
): WebAuth {
  const sessions = new SessionStore<WebSessionSubject>();
  const sessionId = (request: FastifyRequest) => parseCookies(request.headers.cookie)[WEB_COOKIE];
  const adminAvailable = () => hasAdminRoutes && store.hasActiveAdmin();

  function resolveIdentity(subject: WebSessionSubject): Identity | null {
    const identity = store.getWebUser(subject);
    if (identity && !hasAdminRoutes) identity.canAdmin = false;
    return identity;
  }

  function identify(request: FastifyRequest): WebSession | null {
    const session = sessions.get(sessionId(request));
    if (!session) return null;
    // Both credential freshness and management authorization come from the current database state.
    const identity = resolveIdentity(session.subject);
    if (!identity) {
      sessions.revoke(session.id);
      return null;
    }
    return { ...identity, session };
  }

  void app.register(async (scope) => {
    scope.addHook("onRequest", async (_request, reply) => {
      reply.header("cache-control", "no-store");
    });

    scope.post("/login", async (request, reply) => {
      if (!sameOrigin(request)) return authError(reply, 403, "invalid origin");
      const body = request.body as Record<string, unknown> | null;
      const loginEmail = canonicalEmail(typeof body?.email === "string" ? body.email : "");
      const password = typeof body?.password === "string" && body.password.length <= 200 ? body.password : "";
      const key = `${request.ip || "unknown"}\n${loginEmail ?? ""}`;
      const limit = limiter.consume(key);
      if (!limit.allowed) {
        reply.header("retry-after", String(limit.retryAfterSeconds));
        return authError(reply, 429, "too many login attempts");
      }

      let subject: WebSessionSubject;
      try {
        subject = store.authenticateWebUser(loginEmail ?? "", password);
      } catch (error) {
        if (error instanceof Error && "statusCode" in error && (error.statusCode === 401 || error.statusCode === 403)) {
          return authError(reply, error.statusCode, error.message);
        }
        throw error;
      }
      const identity = resolveIdentity(subject);
      if (!identity) return authError(reply, 401, "unauthorized");
      if (identity.user.status !== "active") return authError(reply, 403, "user disabled");

      limiter.reset(key);
      sessions.revoke(sessionId(request));
      const session = sessions.create(subject);
      reply.header("set-cookie", cookieHeader(WEB_COOKIE, session.id, SESSION_MAX_AGE, {
        secure: requestProtocol(request) === "https",
      }));
      return { ...identity, csrf: session.csrf };
    });

    scope.get("/session", async (request, reply) => {
      const identity = identify(request);
      if (!identity) return authError(reply, 401, "unauthorized");
      if (identity.user.status !== "active") return authError(reply, 403, "user disabled");
      const { session, ...view } = identity;
      return { ...view, csrf: session.csrf };
    });

    scope.post("/logout", async (request, reply) => {
      const session = identify(request)?.session;
      if (!session) return authError(reply, 401, "unauthorized");
      if (!verifyWebWrite(request, reply, session)) return reply;
      sessions.revoke(session.id);
      reply.header("set-cookie", clearCookieHeader(WEB_COOKIE, { secure: requestProtocol(request) === "https" }));
      return { ok: true };
    });
  }, { prefix: "/api/auth" });

  return { identify, adminAvailable };
}

export function authError(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ error: { message, type: "viate_error" } });
}

export function verifyWebWrite(request: FastifyRequest, reply: FastifyReply, session: Pick<SessionRecord, "csrf">): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  if (!sameOrigin(request)) {
    authError(reply, 403, "invalid origin");
    return false;
  }
  if (!csrfEqual(session.csrf, headerValue(request.headers["x-viate-csrf"]))) {
    authError(reply, 403, "invalid csrf token");
    return false;
  }
  return true;
}

function requestProtocol(request: FastifyRequest): string {
  return headerValue(request.headers["x-forwarded-proto"]) ?? request.protocol;
}

export function sameOrigin(request: FastifyRequest): boolean {
  const origin = headerValue(request.headers.origin);
  const host = headerValue(request.headers.host);
  if (!host) return false;
  const expected = `${requestProtocol(request)}://${host}`;
  if (origin) return origin === expected;

  const referer = headerValue(request.headers.referer);
  if (!referer) return false;
  try {
    return new URL(referer).origin === expected;
  } catch {
    return false;
  }
}

export function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
