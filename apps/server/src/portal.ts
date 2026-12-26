import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ResolvedChatDispatch } from "./chat.js";
import { authError, verifyWebWrite, type WebAuth } from "./web-auth.js";
import type { AdminStore, GatewayUser, StoredApiKey } from "./store.js";

export type PortalRouteOptions = {
  store: AdminStore;
  webAuth: WebAuth;
  dispatchChat?: ResolvedChatDispatch;
};

type PortalRequest = FastifyRequest & {
  portalUser?: GatewayUser;
};

export async function registerPortalRoutes(app: FastifyInstance, options: PortalRouteOptions): Promise<void> {
  app.addHook("preHandler", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const identity = options.webAuth.identify(request);
    if (!identity) return authError(reply, 401, "unauthorized");
    if (identity.user.status !== "active") return authError(reply, 403, "user disabled");
    if (!verifyWebWrite(request, reply, identity.session)) return reply;
    (request as PortalRequest).portalUser = identity.user;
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
      apiKeys: user ? options.store.listApiKeys(user.id).map(toPortalApiKey) : [],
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
    let budgetLimitUsd: string | null = null;
    if (body.budgetLimitUsd !== undefined && body.budgetLimitUsd !== null) {
      if (typeof body.budgetLimitUsd !== "string") {
        return reply
          .code(400)
          .send({ error: { message: "budget must be a positive decimal USD amount", type: "viate_error" } });
      }
      budgetLimitUsd = body.budgetLimitUsd;
    }
    try {
      const created = options.store.createApiKey(name, user.id, channelId, { budgetLimitUsd });
      return {
        apiKey: toPortalApiKey(created.apiKey),
        secret: created.secret,
      };
    } catch (error) {
      return sendStoreError(reply, error);
    }
  });

  app.patch("/api/portal/keys/:id", async (request, reply) => {
    const user = (request as PortalRequest).portalUser;
    if (!user) {
      return reply.code(401).send({ error: { message: "unauthorized", type: "viate_error" } });
    }
    const { id } = request.params as { id: string };
    const body = asRecord(request.body);
    if (!Object.prototype.hasOwnProperty.call(body, "budgetLimitUsd")) {
      return reply.code(400).send({ error: { message: "budgetLimitUsd is required", type: "viate_error" } });
    }
    if (body.budgetLimitUsd !== null && typeof body.budgetLimitUsd !== "string") {
      return reply
        .code(400)
        .send({ error: { message: "budget must be a positive decimal USD amount", type: "viate_error" } });
    }
    try {
      const updated = options.store.updateApiKeyBudget(id, user.id, body.budgetLimitUsd);
      return { apiKey: toPortalApiKey(updated) };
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
            inputModalities: model.input_modalities,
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

function toPortalApiKey(key: StoredApiKey) {
  return {
    id: key.id,
    name: key.name,
    prefix: key.prefix,
    createdAt: key.createdAt,
    userId: key.userId,
    channelId: key.channelId,
    kind: key.kind,
    externalRef: key.externalRef,
    managed: key.ownerClientId !== null,
    budgetLimitUsd: key.budgetLimitUsd,
    budgetSpentUsd: key.budgetSpentUsd,
    budgetReservedUsd: key.budgetReservedUsd,
    budgetAvailableUsd: key.budgetAvailableUsd,
    budgetTrackedSince: key.budgetTrackedSince,
  };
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

