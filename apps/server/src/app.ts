import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { ProviderHandler } from "@viateai/sdk";
import type { PluginLoadFailure } from "@viateai/plugin-manager";
import { registerAdminRoutes, type PluginOperator } from "./admin.js";
import { registerChatRoute, type ChatRouteOptions, type ModelPriceLookup } from "./chat.js";
import { createKeepaliveScheduler } from "./keepalive.js";
import { deriveDefaultEndpointTypes } from "./endpoints.js";
import type { PluginRuntime } from "./plugin-runtime.js";
import { registerAdminStatic } from "./static.js";
import { registerOAuthRoutes } from "./oauth.js";
import { registerPortalRoutes } from "./portal.js";
import { LoginRateLimiter } from "./rate-limit.js";
import { loadPaymentRuntime, registerEpayNotifyRoute, registerPortalPaymentRoutes, type PaymentRuntime } from "./payments.js";
import { registerServiceRoutes } from "./service.js";
import { createSubscriptionScheduler } from "./subscription.js";
import type { AdminStore } from "./store.js";
import { registerWebAuth } from "./web-auth.js";
import { RequestLogRecorder } from "./request-logs.js";
import { multipartAudioBody } from "./audio.js";
import { multipartImageBody } from "./images.js";
import { multipartVideoBody, VIDEO_MULTIPART_PATHS } from "./videos.js";

export type HealthResponse = {
  status: "ok";
};

export type BuildAppOptions = {
  logger?: FastifyServerOptions["logger"];
  trustProxy?: FastifyServerOptions["trustProxy"];
  providers?: ProviderHandler[];
  pluginFailures?: PluginLoadFailure[];
  pluginManager?: PluginOperator;
  pluginRuntime?: PluginRuntime;
  store?: AdminStore;
  adminUiDist?: string | null;
  modelPrices?: ModelPriceLookup;
  userMaxInflight?: number;
  connectionMaxInflight?: number;
  logPayloads?: boolean;
  requestLogRetentionMs?: number;
  requestLogPayloadRetentionMs?: number;
  publicUrl?: string | null;
  payments?: PaymentRuntime;
};

export type App = FastifyInstance;

const healthResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["status"],
  properties: {
    status: { type: "string", enum: ["ok"] },
  },
} as const;

export function createApp(options: Pick<BuildAppOptions, "logger" | "trustProxy"> = {}): App {
  const app = Fastify({
    logger: options.logger ?? true,
    bodyLimit: 32 * 1024 * 1024,
    trustProxy: options.trustProxy ?? false,
  });
  app.addContentTypeParser("text/plain", { parseAs: "string" }, (_request, body, done) => {
    if (body === "") {
      done(null, undefined);
      return;
    }
    done(null, body);
  });
  app.addContentTypeParser("multipart/form-data", { parseAs: "buffer" }, (request, body, done) => {
    try {
      const contentType = request.headers["content-type"];
      const header = Array.isArray(contentType) ? contentType[0] : contentType;
      const path = request.url.split("?")[0] ?? "";
      const parsed = VIDEO_MULTIPART_PATHS[path]
        ? multipartVideoBody(header, body as Buffer)
        : path === "/v1/audio/transcriptions"
          ? multipartAudioBody(header, body as Buffer)
          : multipartImageBody(header, body as Buffer);
      done(null, parsed);
    } catch (error) {
      done(error as Error, undefined);
    }
  });
  return app;
}

export async function registerApp(app: App, options: Omit<BuildAppOptions, "logger"> = {}): Promise<App> {
  const runtime = options.pluginRuntime;
  const pluginFailures = runtime?.failures ?? options.pluginFailures ?? [];
  for (const failure of pluginFailures) {
    app.log.error({ plugin: failure.name, err: failure.error }, "plugin failed to load");
  }

  app.get<{ Reply: HealthResponse }>(
    "/health",
    {
      schema: {
        response: {
          200: healthResponseSchema,
        },
      },
    },
    async () => ({ status: "ok" }),
  );

  const store = options.store;
  const requestLogs = store
    ? new RequestLogRecorder(store, {
        logPayloads: options.logPayloads,
        retentionMs: options.requestLogRetentionMs,
        payloadRetentionMs: options.requestLogPayloadRetentionMs,
      })
    : undefined;
  // The runtime map mutates in place on every reload; everything below keeps
  // the same reference so a hot swap needs no re-registration.
  const providers =
    runtime?.providers ?? new Map((options.providers ?? []).map((provider) => [provider.id, provider]));
  if (store) {
    store.setDefaultEndpointTypesResolver((providerId) => deriveDefaultEndpointTypes(providers.get(providerId)));
    store.setProviderLookup((providerId) => providers.get(providerId));
    store.reconcileLegacyChannelRules();
  }
  const subscriptions = store
    ? createSubscriptionScheduler({ store, providers, log: app.log })
    : undefined;
  const keepalive = store
    ? createKeepaliveScheduler({
        store,
        providers,
        log: app.log,
        onNeedsReauth: (connectionId) => subscriptions?.pauseForReauth(connectionId),
      })
    : undefined;
  if (requestLogs) {
    app.addHook("onClose", async () => {
      await requestLogs.close();
    });
  }
  if (subscriptions) {
    app.addHook("onClose", async () => {
      subscriptions.stop();
    });
    subscriptions.start();
  }
  if (keepalive) {
    app.addHook("onClose", async () => {
      keepalive.stop();
    });
    void keepalive.start().catch((error: unknown) => {
      app.log.error({ err: error }, "keepalive startup failed");
    });
  }
  if (runtime) {
    runtime.subscribe(() => {
      store?.reconcileLegacyChannelRules();
      keepalive?.reconcile();
      subscriptions?.reconcile();
    });
    app.addHook("onClose", async () => {
      runtime.stop();
    });
  }

  const chat: ChatRouteOptions = {
    providers: options.providers ?? [],
    pluginRuntime: runtime,
    authenticateClient: store ? (secret) => store.verifyApiKey(secret) : undefined,
    store,
    requestLogs,
    modelPrices: options.modelPrices,
    onUpstreamAuthFailure: (connectionId) => keepalive?.nudge(connectionId, "request"),
    userMaxInflight: options.userMaxInflight,
    connectionMaxInflight: options.connectionMaxInflight,
  };
  const dispatchChat = await registerChatRoute(app, chat);

  const loginLimiter = new LoginRateLimiter();
  const pluginManager = options.pluginManager;
  const webAuth = store ? registerWebAuth(app, store, loginLimiter, Boolean(pluginManager)) : null;
  if (store && webAuth) {
    if (pluginManager) {
      await app.register(async (scope) => registerAdminRoutes(scope, {
        webAuth,
        pluginManager,
        store,
        providers: options.providers ?? [],
        pluginFailures: options.pluginFailures ?? [],
        pluginRuntime: runtime,
        requestLogs,
        subscriptions,
        modelPrices: options.modelPrices,
      }));
    }
    const payments = options.payments ?? loadPaymentRuntime({});
    await app.register(async (scope) => {
      await registerPortalRoutes(scope, { store, webAuth, dispatchChat });
      registerPortalPaymentRoutes(scope, store, payments);
    });
    await registerOAuthRoutes(app, { store, publicUrl: options.publicUrl ?? null, loginLimiter });
    await registerServiceRoutes(app, { store });
    registerEpayNotifyRoute(app, store, payments);
  }

  await registerAdminStatic(app, options.adminUiDist ?? null, webAuth);
  return app;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<App> {
  return registerApp(createApp({ logger: options.logger, trustProxy: options.trustProxy }), options);
}
