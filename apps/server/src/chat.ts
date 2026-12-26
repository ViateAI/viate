import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  INBOUND_HEADER_ALLOWLIST,
  OUTBOUND_HEADER_ALLOWLIST,
  pickAllowedHeaders,
  type HttpExchange,
  type ProviderHandler,
  type RequestUsage,
} from "@viateai/sdk";
import { createDispatchPhaseTrace, dispatchRouted, RouteError } from "./routing.js";
import { parseRequestModel, resolvePublishedMembers } from "./catalog.js";
import {
  applyChannelRatio,
  channelAccessForModel,
  memberMatchesChannelSources,
  type Channel,
  type ChannelModelRule,
  type ChannelSourceSpec,
} from "./channels.js";
import {
  buildAbnormalPhaseLog,
  classifyOutcome,
  clientErrorMessage,
  endpointForCapability,
  isStreamRequest,
  redactLogError,
  rawRequestModelFrom,
  type AbnormalPhaseInput,
  type RequestLogEndpoint,
  type RequestLogOutcome,
  type RequestLogRecorder,
} from "./request-logs.js";
import type { PluginRuntime } from "./plugin-runtime.js";
import {
  usageBaseNano,
  type AdminStore,
  type RequestAttemptRecord,
  type StoredApiKey,
  type StoredVideoRequest,
} from "./store.js";
import { tapExchange, type TapReadFailure } from "./usage-frames.js";
import { estimateInputTokens, estimateOutputHoldTokens, estimateOutputTokens } from "./usage-estimate.js";
import { assertAudioRequest, loggedRequestBody, loggedResponseBody } from "./audio.js";
import { captureVideoJob } from "./videos.js";
import { selectContextPrice, type ModelPriceRate } from "./model-prices.js";

export type ClientAuthenticator = (secret: string | undefined) => StoredApiKey | null;

export type ModelPriceLookup = {
  lookup(modelId: string): ModelPriceRate | null;
  ready: boolean;
};

export type ChatRouteOptions = {
  providers: ProviderHandler[];
  /** Live registry; it is swapped in place on every plugin reload. */
  pluginRuntime?: PluginRuntime;
  authenticateClient?: ClientAuthenticator;
  store?: AdminStore;
  requestLogs?: RequestLogRecorder;
  onUpstreamAuthFailure?: (connectionId: string) => void;
  modelPrices?: ModelPriceLookup;
  userMaxInflight?: number;
  connectionMaxInflight?: number;
};

type Capability =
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
  | "videoExtensions";

const CORE_TIMEOUT_MS = 10 * 60 * 1_000;

type RequestClock = {
  receivedAt: number;
  abortAt: number | null;
  abortSource: "client" | "core_timeout" | "none";
  clientAbort: AbortController;
  detach: () => void;
};

type AuthenticatedRequest = FastifyRequest & {
  viateV1?: { apiKey?: StoredApiKey; clock: RequestClock };
};

export async function registerChatRoute(app: FastifyInstance, options: ChatRouteOptions): Promise<ResolvedChatDispatch> {
  const providers =
    options.pluginRuntime?.providers ??
    new Map(options.providers.map((provider) => [provider.id, provider]));

  app.addHook("onRequest", async (request, reply) => {
    const routeUrl = request.routeOptions.url;
    const path = request.url.split("?")[0] ?? request.url;
    const interactionsRoute =
      (routeUrl !== undefined && GOOGLE_INTERACTIONS_ROUTES.has(routeUrl)) ||
      isGoogleInteractionsPath(path);
    const v1Route =
      (routeUrl !== undefined && routeUrl.startsWith("/v1/")) ||
      path.startsWith("/v1/");
    if (!v1Route && !interactionsRoute) {
      return;
    }
    const clock = attachRequestClock(reply);
    (request as AuthenticatedRequest).viateV1 = { clock };
    const apiKey =
      options.authenticateClient?.(clientSecretFrom(request, { allowGoogleApiKey: interactionsRoute })) ?? null;
    if (!apiKey) {
      clock.detach();
      return viateError(reply, 401, "invalid api key");
    }
    if (!apiKey.userId) {
      clock.detach();
      return viateError(reply, 403, "api key is not bound to a user");
    }
    bindResolvedApiKey(request, reply, apiKey);
  });

  app.post("/v1/chat/completions", (request, reply) =>
    dispatch(request, reply, "chatCompletions", options, providers),
  );
  app.get("/v1/models", (request, reply) =>
    dispatch(request, reply, "listModels", options, providers),
  );
  app.post("/v1/embeddings", (request, reply) =>
    dispatch(request, reply, "embeddings", options, providers),
  );
  app.post("/v1/responses", (request, reply) =>
    dispatch(request, reply, "responses", options, providers),
  );
  app.post("/v1/responses/compact", (request, reply) =>
    dispatch(request, reply, "responsesCompact", options, providers),
  );
  app.post("/v1beta/interactions", (request, reply) =>
    dispatch(request, reply, "interactions", options, providers),
  );
  // Escape literal ":" in find-my-way so only the exact ":createPerUserQuota" action matches.
  app.post("/v1beta/interactions::createPerUserQuota", (request, reply) =>
    dispatch(request, reply, "interactions", options, providers),
  );
  app.post("/v1/images/generations", (request, reply) =>
    dispatch(request, reply, "imageGenerations", options, providers),
  );
  app.post("/v1/images/edits", (request, reply) =>
    dispatch(request, reply, "imageEdits", options, providers),
  );
  app.post("/v1/audio/transcriptions", (request, reply) =>
    dispatch(request, reply, "audioTranscriptions", options, providers),
  );
  app.post("/v1/audio/speech", (request, reply) =>
    dispatch(request, reply, "audioSpeech", options, providers),
  );
  app.post("/v1/videos/generations", (request, reply) =>
    dispatch(request, reply, "videoGenerations", options, providers),
  );
  app.post("/v1/videos/edits", (request, reply) =>
    dispatch(request, reply, "videoEdits", options, providers),
  );
  app.post("/v1/videos/extensions", (request, reply) =>
    dispatch(request, reply, "videoExtensions", options, providers),
  );
  app.get<{ Params: { requestId: string } }>("/v1/videos/:requestId", (request, reply) =>
    pollVideo(request, reply, options, providers),
  );
  app.get("/v1/user/balance", (request, reply) => userBalance(request, reply, options));

  return (request, reply, capability, apiKey) => {
    bindResolvedApiKey(request, reply, apiKey);
    return dispatch(request, reply, capability, options, providers);
  };
}

export type ResolvedChatDispatch = (
  request: FastifyRequest,
  reply: FastifyReply,
  capability: "chatCompletions" | "listModels",
  apiKey: StoredApiKey,
) => Promise<FastifyReply | undefined>;

function bindResolvedApiKey(request: FastifyRequest, reply: FastifyReply, apiKey: StoredApiKey): void {
  const state = (request as AuthenticatedRequest).viateV1;
  const clock = state?.clock ?? attachRequestClock(reply);
  (request as AuthenticatedRequest).viateV1 = { apiKey, clock };
}

async function dispatch(
  request: FastifyRequest,
  reply: FastifyReply,
  capability: Capability,
  options: ChatRouteOptions,
  providers: Map<string, ProviderHandler>,
): Promise<FastifyReply | undefined> {
  const apiKey = requireBoundApiKey(request, reply);
  if (!apiKey) {
    return;
  }
  const clock = requestClock(request, reply);
  const clientAbort = clock.clientAbort;
  const coreTimeout = AbortSignal.timeout(CORE_TIMEOUT_MS);
  coreTimeout.addEventListener("abort", () => noteAbort(clock, "core_timeout"), { once: true });
  const signal = AbortSignal.any([clientAbort.signal, coreTimeout]);
  const headers = pickAllowedHeaders(request.headers, INBOUND_HEADER_ALLOWLIST);
  const startedAt = clock.receivedAt;
  const requestId = randomUUID();
  const trace = createDispatchPhaseTrace();
  const billUserId = apiKey.userId;
  let admitted = false;
  let billRequestId: string | null = null;
  let billedRates: ModelPriceRate | null = null;
  let billedPerRequestNano = 0;
  let billedRatioNumerator = 1;
  let billedRatioDenominator = 1;
  let ownedBody: ReadableStream<Uint8Array> | null = null;
  const rawModel = rawRequestModelFrom(request.body);
  const requestedModel = rawModel?.trim() || null;
  let rawAliasModel: string | null = null;
  const settle = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, includePerRequest = false) => {
    if (!admitted || !billRequestId || !billUserId || !options.store) {
      return;
    }
    const rates = billedRates ? selectContextPrice(billedRates, inputTokens) : null;
    options.store.settleUsage({
      userId: billUserId,
      requestId: billRequestId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      inputNanoPerMillion: rates?.inputNanoPerMillion ?? 0,
      outputNanoPerMillion: rates?.outputNanoPerMillion ?? 0,
      ...(rates?.cacheReadNanoPerMillion != null
        ? { cacheReadNanoPerMillion: rates.cacheReadNanoPerMillion }
        : {}),
      perRequestNano: includePerRequest ? billedPerRequestNano : 0,
      ratioNumerator: billedRatioNumerator,
      ratioDenominator: billedRatioDenominator,
    });
  };

  const logDispatch = (input: {
    status: number;
    outcome: RequestLogOutcome;
    endpoint: RequestLogEndpoint;
    requestModel: string | null;
    upstreamModel: string | null;
    providerId: string | null;
    connectionId: string | null;
    attempts: RequestAttemptRecord[];
    usage: RequestUsage | null;
    usageSource?: "parser" | "estimated" | "missing";
    ttfbMs: number | null;
    responseBody: unknown;
    payloadTruncated: boolean;
    readFailure: TapReadFailure | null;
    logError: string | null;
  }) => {
    const cleanupAt = Date.now();
    options.requestLogs?.record({
      id: requestId,
      startedAt,
      endedAt: clock.abortAt ?? cleanupAt,
      endpoint: input.endpoint,
      stream: isStreamRequest(request.body),
      status: input.status,
      outcome: input.outcome,
      requestModel: input.requestModel,
      upstreamModel: input.upstreamModel,
      providerId: input.providerId,
      connectionId: input.connectionId,
      apiKeyId: apiKey?.id ?? null,
      apiKeyPrefix: apiKey?.prefix ?? null,
      userId: billUserId,
      attempts: input.attempts,
      usage: input.usage,
      usageSource: input.usageSource,
      error: input.logError,
      ttfbMs: input.ttfbMs,
      requestBody: loggedRequestBody(request.body),
      responseBody: input.responseBody,
      payloadTruncated: input.payloadTruncated,
    });
    emitAbnormalPhase(request, {
      requestId,
      endpoint: input.endpoint,
      stream: isStreamRequest(request.body),
      requestModel: input.requestModel,
      status: input.status,
      outcome: input.outcome,
      startedAt,
      abortAt: clock.abortAt,
      cleanupAt,
      handlerStartedAt: trace.handlerStartedAt,
      headersAt: trace.headersAt,
      ttfbMs: input.ttfbMs,
      phase: trace.phase,
      abortSource: clock.abortSource,
      readFailure: input.readFailure,
      attempts: input.attempts,
    });
  };

  try {
    if (capability === "listModels") {
      if (billUserId && options.store) {
        options.store.assertUserActive(billUserId);
      }
      const channel = keyChannel(options.store, apiKey);
      if (channel === "denied") {
        clock.detach();
        return viateError(reply, 403, "channel not available");
      }
      clock.detach();
      return reply.code(200).send(publicCatalogFor(options.store, channel));
    }
    if (!options.store) {
      clock.detach();
      return viateError(reply, 404, "unknown model");
    }
    const effectiveModel = requestedModel ? options.store.resolveModelAlias(requestedModel) : null;
    const isAlias = Boolean(requestedModel && effectiveModel !== requestedModel);
    if (isAlias) {
      rawAliasModel = rawModel;
    }
    if (capability === "audioTranscriptions" || capability === "audioSpeech") {
      assertAudioRequest(capability, request.body);
    }
    const channel = keyChannel(options.store, apiKey);
    if (channel === "denied") {
      throw Object.assign(new Error("channel not available"), { statusCode: 403 });
    }
    let allowedSources: readonly ChannelSourceSpec[] | null = null;
    if (channel && options.store && requestedModel) {
      allowedSources = resolveChannelRequestSources(
        options.store,
        channel.rule,
        requestedModel,
        isAlias,
        effectiveModel ?? requestedModel,
        providers.keys(),
      );
    }
    if (channel && billUserId) {
      billedRatioNumerator = channel.ratioNumerator;
      billedRatioDenominator = channel.ratioDenominator;
    }
    if (billUserId && options.store) {
      if (requestedModel) {
        const catalog = options.modelPrices;
        if (!catalog?.ready) {
          throw Object.assign(new Error("model prices unavailable"), { statusCode: 503 });
        }
        const rate = catalog.lookup(requestedModel);
        if (!rate) {
          throw Object.assign(new Error("model price unavailable"), { statusCode: 400 });
        }
        billedRates = {
          inputNanoPerMillion: rate.inputNanoPerMillion,
          outputNanoPerMillion: rate.outputNanoPerMillion,
          ...(rate.cacheReadNanoPerMillion != null
            ? { cacheReadNanoPerMillion: rate.cacheReadNanoPerMillion }
            : {}),
          ...(rate.contextTiers?.length ? { contextTiers: rate.contextTiers.map((tier) => ({ ...tier })) } : {}),
        };
        billedPerRequestNano = rate.perRequestNano ?? 0;
      }
    }
    if (billUserId && options.store) {
      billRequestId = requestId;
      let holdNano = 0;
      if (billedRates) {
        const estimatedInput = estimateInputTokens(request.body);
        const rates = selectContextPrice(billedRates, estimatedInput);
        const hold = applyChannelRatio(
          usageBaseNano({
            inputTokens: estimatedInput,
            outputTokens: estimateOutputHoldTokens(request.body),
            inputNanoPerMillion: rates.inputNanoPerMillion,
            outputNanoPerMillion: rates.outputNanoPerMillion,
            perRequestNano: billedPerRequestNano,
          }),
          billedRatioNumerator,
          billedRatioDenominator,
        );
        const maxHold = BigInt(Number.MAX_SAFE_INTEGER);
        if (hold > 0n) {
          holdNano = hold > maxHold ? Number.MAX_SAFE_INTEGER : Number(hold);
        }
      }
      options.store.admitUser(billUserId, options.userMaxInflight ?? 20, {
        requestId: billRequestId,
        holdNano,
        apiKeyId: apiKey.id,
      });
      admitted = true;
    }
    const routed = await dispatchRouted(
      options.store,
      providers,
      capability,
      { body: request.body, headers, signal },
      clientAbort.signal,
      options.onUpstreamAuthFailure,
      allowedSources,
      options.connectionMaxInflight,
      trace,
    );
    ownedBody = routed.exchange.body;
    const captured = isVideoSubmit(capability)
      ? await captureVideoJob(routed.exchange, routed, options.store, apiKey, signal)
      : routed.exchange;
    ownedBody = captured.body;
    const { exchange, tap } = tapExchange(captured, startedAt, {
      client: clientAbort.signal,
      core: coreTimeout,
    });
    ownedBody = exchange.body;
    const sent = sendUpstream(reply, exchange);
    ownedBody = null;
    void tap
      .then((result) => {
        const clientAborted = clock.abortSource === "client" || result.readFailure === "client";
        const coreTimedOut =
          !clientAborted && (clock.abortSource === "core_timeout" || result.readFailure === "core_timeout");
        const readFailed = !clientAborted && !coreTimedOut && result.readFailure === "upstream";
        if (clock.abortSource === "none") {
          if (clientAborted) {
            noteAbort(clock, "client");
          } else if (coreTimedOut) {
            noteAbort(clock, "core_timeout");
          }
        }
        const outcome = classifyOutcome(exchange.status, clientAborted, coreTimedOut, readFailed);
        const billed = billableUsage({
          usage: result.usage,
          status: exchange.status,
          clientAborted,
          requestBody: request.body,
          responseText: result.text,
          contentType: exchange.headers["content-type"],
        });
        settle(billed.inputTokens, billed.outputTokens, billed.cacheReadTokens, billed.includePerRequest);
        logDispatch({
          status: exchange.status,
          outcome,
          endpoint: endpointForCapability(capability),
          requestModel: rawAliasModel ?? routed.requestModel,
          upstreamModel: routed.upstreamModel,
          providerId: routed.providerId,
          connectionId: routed.connectionId,
          attempts: routed.attempts,
          usage: billed.usage,
          usageSource: billed.usageSource,
          ttfbMs: result.ttfbMs,
          responseBody: loggedResponseBody(capability, exchange.headers["content-type"], result.responseBody),
          payloadTruncated: result.truncated,
          readFailure: readFailed ? "upstream" : null,
          logError: readFailed
            ? "upstream_read_error"
            : exchange.status >= 400
              ? `upstream ${exchange.status}`
              : null,
        });
      })
      .catch(() => {
        settle(0, 0);
        const clientAborted = clock.abortSource === "client";
        const coreTimedOut = !clientAborted && clock.abortSource === "core_timeout";
        const readFailed = !clientAborted && !coreTimedOut;
        logDispatch({
          status: clientAborted ? 499 : coreTimedOut ? 504 : 500,
          outcome: classifyOutcome(500, clientAborted, coreTimedOut, readFailed),
          endpoint: endpointForCapability(capability),
          requestModel: rawAliasModel ?? routed.requestModel,
          upstreamModel: routed.upstreamModel,
          providerId: routed.providerId,
          connectionId: routed.connectionId,
          attempts: routed.attempts,
          usage: null,
          ttfbMs: null,
          responseBody: null,
          payloadTruncated: false,
          readFailure: readFailed ? "upstream" : null,
          logError: clientAborted ? "aborted" : coreTimedOut ? "timeout" : "upstream_error",
        });
      });
    return sent;
  } catch (error) {
    clock.detach();
    if (ownedBody) {
      const body = ownedBody;
      ownedBody = null;
      try {
        await body.cancel();
      } catch {
        // The unused upstream body may already be closed.
      }
    }
    const clientAborted = clock.abortSource === "client";
    const timedOut = !clientAborted && clock.abortSource === "core_timeout";
    if (clientAborted) {
      settle(estimateInputTokens(request.body), 0);
    } else {
      settle(0, 0);
    }
    const statusFromError =
      typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : undefined;
    const status = clientAborted ? 499 : timedOut ? 504 : statusFromError ?? 500;
    const message = error instanceof Error ? error.message : String(error);
    const lastAttempt = error instanceof RouteError ? error.attempts.at(-1) : undefined;
    const attempts = error instanceof RouteError ? error.attempts : [];
    const outcome = classifyOutcome(status, clientAborted, timedOut);
    if (capability !== "listModels") {
      logDispatch({
        status,
        outcome,
        endpoint: endpointForCapability(capability),
        requestModel: rawAliasModel ?? requestedModel,
        upstreamModel: lastAttempt?.upstreamModel ?? null,
        providerId: lastAttempt?.providerId ?? null,
        connectionId: lastAttempt?.connectionId ?? null,
        attempts,
        usage: null,
        ttfbMs: null,
        responseBody: null,
        payloadTruncated: false,
        readFailure: null,
        logError: redactLogError(message),
      });
    }
    if (clientAborted) {
      if (!reply.sent) {
        return reply.code(499).send();
      }
      return;
    }
    if (timedOut) {
      if (!reply.sent) {
        return viateError(reply, 504, "upstream request failed");
      }
      return;
    }
    if (statusFromError) {
      return viateError(reply, statusFromError, clientErrorMessage(message));
    }
    return viateError(reply, 500, clientErrorMessage(message));
  }
}

function isVideoSubmit(capability: Capability): boolean {
  return capability === "videoGenerations" || capability === "videoEdits" || capability === "videoExtensions";
}

function userBalance(request: FastifyRequest, reply: FastifyReply, options: ChatRouteOptions): FastifyReply {
  const apiKey = requireBoundApiKey(request, reply);
  if (!apiKey) {
    return reply;
  }
  const user = options.store?.getUser(apiKey.userId!) ?? null;
  if (!user) {
    return viateError(reply, 404, "user not found");
  }
  if (user.status !== "active") {
    return viateError(reply, 403, "user disabled");
  }
  return reply.send({ balanceUsd: user.balanceUsd });
}

async function pollVideo(
  request: FastifyRequest<{ Params: { requestId: string } }>,
  reply: FastifyReply,
  options: ChatRouteOptions,
  providers: Map<string, ProviderHandler>,
): Promise<FastifyReply | undefined> {
  const apiKey = requireBoundApiKey(request, reply);
  if (!apiKey) {
    return;
  }
  const startedAt = Date.now();
  const job = options.store?.getVideoRequest(request.params.requestId) ?? null;
  if (!job) {
    return viateError(reply, 404, "unknown video request");
  }
  if (job.userId ? job.userId !== apiKey?.userId : job.apiKeyId !== apiKey?.id) {
    return viateError(reply, 403, "forbidden");
  }
  const store = options.store;
  const stored = store?.getConnection(job.connectionId) ?? null;
  if (!store || !stored) {
    return viateError(reply, 404, "unknown video request");
  }
  const credentials = store.getCredentials(job.connectionId);
  if (credentials === null) {
    return viateError(reply, 404, "unknown video request");
  }
  const handler = providers.get(job.providerId)?.videoResult;
  if (!handler) {
    return viateError(reply, 404, "capability not supported");
  }

  const body = { request_id: job.requestId };
  const signal = AbortSignal.timeout(CORE_TIMEOUT_MS);
  try {
    const upstream = await handler(
      { body, headers: pickAllowedHeaders(request.headers, INBOUND_HEADER_ALLOWLIST), signal },
      {
        connectionId: job.connectionId,
        providerId: job.providerId,
        credentials,
        settings: stored.settings ?? {},
      },
    );
    const { exchange, tap } = tapExchange(upstream, startedAt, { core: signal });
    const sent = sendUpstream(reply, exchange);
    void tap
      .then((result) => {
        const aborted = result.readFailure === "client";
        const timedOut = !aborted && result.readFailure === "core_timeout";
        const readFailed = result.readFailure === "upstream";
        recordVideoResult(options, job, apiKey, {
          startedAt,
          status: exchange.status,
          aborted,
          timedOut,
          readFailed,
          error: aborted
            ? "aborted"
            : timedOut
              ? "timeout"
              : readFailed
                ? "upstream_read_error"
                : exchange.status >= 400
                  ? `upstream ${exchange.status}`
                  : null,
          ttfbMs: result.ttfbMs,
          requestBody: body,
          responseBody: loggedResponseBody("videoResult", exchange.headers["content-type"], result.responseBody),
          payloadTruncated: result.truncated,
        });
      })
      .catch(() => {});
    return sent;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status =
      typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
    recordVideoResult(options, job, apiKey, {
      startedAt,
      status,
      error: message,
      ttfbMs: null,
      requestBody: body,
      responseBody: null,
      payloadTruncated: false,
    });
    return viateError(reply, status, clientErrorMessage(message));
  }
}

function recordVideoResult(
  options: ChatRouteOptions,
  job: StoredVideoRequest,
  apiKey: StoredApiKey | null,
  event: {
    startedAt: number;
    status: number;
    error: string | null;
    ttfbMs: number | null;
    requestBody: unknown;
    responseBody: unknown;
    payloadTruncated: boolean;
    aborted?: boolean;
    timedOut?: boolean;
    readFailed?: boolean;
  },
): void {
  options.requestLogs?.record({
    startedAt: event.startedAt,
    endedAt: Date.now(),
    endpoint: "videos.result",
    stream: false,
    status: event.status,
    outcome: classifyOutcome(event.status, event.aborted === true, event.timedOut === true, event.readFailed === true),
    requestModel: job.modelId,
    upstreamModel: job.modelId,
    providerId: job.providerId,
    connectionId: job.connectionId,
    apiKeyId: apiKey?.id ?? null,
    apiKeyPrefix: apiKey?.prefix ?? null,
    userId: apiKey?.userId ?? null,
    attempts: [],
    usage: null,
    error: event.error,
    ttfbMs: event.ttfbMs,
    requestBody: loggedRequestBody(event.requestBody),
    responseBody: event.responseBody,
    payloadTruncated: event.payloadTruncated,
  });
}

const GOOGLE_INTERACTIONS_ROUTES = new Set([
  "/v1beta/interactions",
  "/v1beta/interactions::createPerUserQuota",
]);

function isGoogleInteractionsPath(path: string): boolean {
  return path === "/v1beta/interactions" || path === "/v1beta/interactions:createPerUserQuota";
}

function requireBoundApiKey(request: FastifyRequest, reply: FastifyReply): StoredApiKey | null {
  const state = (request as AuthenticatedRequest).viateV1;
  const apiKey = state?.apiKey ?? null;
  if (!apiKey) {
    state?.clock.detach();
    viateError(reply, 401, "invalid api key");
    return null;
  }
  if (!apiKey.userId) {
    state?.clock.detach();
    viateError(reply, 403, "api key is not bound to a user");
    return null;
  }
  return apiKey;
}

function clientSecretFrom(
  request: FastifyRequest,
  options?: { allowGoogleApiKey?: boolean },
): string | undefined {
  const header = request.headers["x-api-key"];
  const xApiKey = Array.isArray(header) ? header[0] : header;
  if (xApiKey?.trim()) {
    return xApiKey.trim();
  }
  if (options?.allowGoogleApiKey) {
    const googHeader = request.headers["x-goog-api-key"];
    const googApiKey = Array.isArray(googHeader) ? googHeader[0] : googHeader;
    if (googApiKey?.trim()) {
      return googApiKey.trim();
    }
  }
  const authorization = request.headers.authorization;
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!value) {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)/i.exec(value);
  return match?.[1];
}

function resolveChannelRequestSources(
  store: AdminStore,
  rule: ChannelModelRule,
  requestedModel: string,
  isAlias: boolean,
  effectiveModel: string,
  loadedProviderIds: Iterable<string>,
): readonly ChannelSourceSpec[] | null {
  if (rule.kind === "all") {
    return null;
  }
  const loadedProviders = [...loadedProviderIds];
  if (isAlias) {
    const access = channelAccessForModel(rule, requestedModel);
    if (!access.allowed) {
      throw Object.assign(new Error("model not available"), { statusCode: 403 });
    }
    const allowedSources = access.sources;
    if (allowedSources !== null) {
      const published = resolvePublishedMembers(store, effectiveModel, loadedProviders);
      if (published.length > 0) {
        if (!published.some((member) => memberMatchesChannelSources(member, allowedSources))) {
          throw Object.assign(new Error("provider not available"), { statusCode: 403 });
        }
      } else {
        const parsedTarget = parseRequestModel(effectiveModel, loadedProviders);
        if (
          parsedTarget.kind === "pin" &&
          !allowedSources.some((source) => source.providerId === parsedTarget.providerId) &&
          !store.hasRegisteredModelForSources(effectiveModel, allowedSources)
        ) {
          throw Object.assign(new Error("provider not available"), { statusCode: 403 });
        }
      }
    }
    return allowedSources;
  }

  const parsed = parseRequestModel(requestedModel, loadedProviders);
  if (parsed.kind === "aggregate") {
    const access = channelAccessForModel(rule, parsed.modelId);
    if (!access.allowed) {
      throw Object.assign(new Error("model not available"), { statusCode: 403 });
    }
    const allowedSources = access.sources;
    if (allowedSources !== null) {
      const published = resolvePublishedMembers(store, requestedModel, loadedProviders);
      if (published.length > 0 && !published.some((member) => memberMatchesChannelSources(member, allowedSources))) {
        throw Object.assign(new Error("provider not available"), { statusCode: 403 });
      }
    }
    return allowedSources;
  }

  const shadowedByAlias = store.resolveModelAlias(parsed.modelId) !== parsed.modelId;
  const pinnedPublished = store.listPublishedMembers({
    providerId: parsed.providerId,
    modelId: parsed.modelId,
  });
  const literalPublished =
    pinnedPublished.length > 0 ? [] : store.listPublishedMembers({ modelId: requestedModel });
  const pinnedAccess = shadowedByAlias
    ? ({ allowed: false } as const)
    : channelAccessForModel(rule, parsed.modelId);
  const literalAccess = channelAccessForModel(rule, requestedModel);

  if (pinnedPublished.length > 0) {
    if (!pinnedAccess.allowed) {
      throw Object.assign(new Error("model not available"), { statusCode: 403 });
    }
    if (
      pinnedAccess.sources !== null &&
      !pinnedPublished.some((member) => memberMatchesChannelSources(member, pinnedAccess.sources))
    ) {
      throw Object.assign(new Error("provider not available"), { statusCode: 403 });
    }
    return pinnedAccess.sources;
  }

  if (literalPublished.length > 0) {
    if (!literalAccess.allowed) {
      throw Object.assign(new Error("model not available"), { statusCode: 403 });
    }
    if (
      literalAccess.sources !== null &&
      !literalPublished.some((member) => memberMatchesChannelSources(member, literalAccess.sources))
    ) {
      throw Object.assign(new Error("provider not available"), { statusCode: 403 });
    }
    return literalAccess.sources;
  }

  if (pinnedAccess.allowed) {
    if (
      pinnedAccess.sources !== null &&
      !pinnedAccess.sources.some((source) => source.providerId === parsed.providerId)
    ) {
      if (literalAccess.allowed) {
        return literalAccess.sources;
      }
      throw Object.assign(new Error("provider not available"), { statusCode: 403 });
    }
    return pinnedAccess.sources;
  }
  if (literalAccess.allowed) {
    return literalAccess.sources;
  }
  throw Object.assign(new Error("model not available"), { statusCode: 403 });
}

function keyChannel(store: AdminStore | undefined, apiKey: StoredApiKey | null): Channel | null | "denied" {
  if (!store || !apiKey?.channelId) {
    return null;
  }
  const channel = store.getChannel(apiKey.channelId);
  if (!channel) {
    return "denied";
  }
  if (apiKey.userId && !store.userHasChannel(apiKey.userId, channel.id)) {
    return "denied";
  }
  return channel;
}

function publicCatalogFor(store: AdminStore | undefined, channel: Channel | null) {
  if (!store) {
    return { object: "list", data: [] };
  }
  if (!channel) {
    return store.listPublicCatalog();
  }
  return store.listChannelCatalog(channel);
}

function sendUpstream(reply: FastifyReply, upstream: HttpExchange): FastifyReply {
  reply.code(upstream.status);
  for (const [name, value] of Object.entries(
    pickAllowedHeaders(upstream.headers, OUTBOUND_HEADER_ALLOWLIST),
  )) {
    reply.header(name, value);
  }
  if (!upstream.body) {
    return reply.send();
  }
  const body: WebReadableStream<Uint8Array> = upstream.body;
  return reply.send(Readable.fromWeb(body));
}

function viateError(reply: FastifyReply, status: number, message: string): FastifyReply {
  return reply.code(status).send({ error: { message, type: "viate_error" } });
}

function emitAbnormalPhase(
  request: FastifyRequest,
  input: Omit<AbnormalPhaseInput, "reqId">,
): void {
  const fields = buildAbnormalPhaseLog({ ...input, reqId: request.id });
  if (!fields) {
    return;
  }
  request.log.warn(fields, "request phase");
}

function attachRequestClock(reply: FastifyReply): RequestClock {
  const clock: RequestClock = {
    receivedAt: Date.now(),
    abortAt: null,
    abortSource: "none",
    clientAbort: new AbortController(),
    detach: () => {},
  };
  const onClose = () => {
    if (!reply.raw.writableFinished) {
      noteAbort(clock, "client");
      clock.clientAbort.abort();
    }
  };
  const detach = () => {
    reply.raw.off("close", onClose);
    reply.raw.off("finish", detach);
    reply.raw.off("error", detach);
  };
  clock.detach = detach;
  reply.raw.on("close", onClose);
  reply.raw.on("finish", detach);
  reply.raw.on("error", detach);
  return clock;
}

function noteAbort(clock: RequestClock, source: "client" | "core_timeout"): void {
  if (clock.abortAt !== null) {
    return;
  }
  clock.abortAt = Date.now();
  clock.abortSource = source;
}

function requestClock(request: FastifyRequest, reply: FastifyReply): RequestClock {
  const state = (request as AuthenticatedRequest).viateV1;
  if (state?.clock) {
    return state.clock;
  }
  const clock = attachRequestClock(reply);
  (request as AuthenticatedRequest).viateV1 = { apiKey: state?.apiKey, clock };
  return clock;
}

function billableUsage(input: {
  usage: RequestUsage | null;
  status: number;
  clientAborted: boolean;
  requestBody: unknown;
  responseText: string;
  contentType: string | undefined;
}): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  usage: RequestUsage | null;
  usageSource: "parser" | "estimated" | "missing";
  includePerRequest: boolean;
} {
  const includePerRequest = input.status >= 200 && input.status < 300;
  if (input.usage) {
    return {
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      cacheReadTokens: input.usage.cacheReadTokens,
      usage: input.usage,
      usageSource: "parser",
      includePerRequest,
    };
  }
  if (includePerRequest || input.clientAborted) {
    const inputTokens = estimateInputTokens(input.requestBody);
    const outputTokens = estimateOutputTokens(input.responseText, input.contentType);
    if (inputTokens + outputTokens > 0) {
      return {
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        usageSource: "estimated",
        includePerRequest,
      };
    }
  }
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    usage: null,
    usageSource: "missing",
    includePerRequest,
  };
}
