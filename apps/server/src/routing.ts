import { createHash } from "node:crypto";
import type { HttpExchange, ProviderConnection, ProviderHandler } from "@viateai/sdk";
import { resolvePublishedMembers } from "./catalog.js";
import { memberMatchesChannelSources, type ChannelSourceSpec } from "./channels.js";
import { redactLogError, type RequestWaitPhase } from "./request-logs.js";
import type { AdminStore, PublishedMember, RequestAttemptRecord } from "./store.js";

const STICKY_TTL_MS = 15 * 60 * 1000;
const STICKY_MAX_ENTRIES = 500;

type StickyEntry = {
  connectionId: string;
  expiresAt: number;
};

const stickyMap = new Map<string, StickyEntry>();

const DEFAULT_CONNECTION_MAX_INFLIGHT = 8;
const connectionInflight = new Map<string, number>();
let connectionEpoch = 0;

export type RoutedCapability =
  | "chatCompletions"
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

export type RoutedResult = {
  exchange: HttpExchange;
  requestModel: string;
  upstreamModel: string | null;
  providerId: string | null;
  connectionId: string | null;
  attempts: RequestAttemptRecord[];
};

export class RouteError extends Error {
  statusCode: number;
  attempts: RequestAttemptRecord[];

  constructor(statusCode: number, message: string, attempts: RequestAttemptRecord[] = []) {
    super(message);
    this.statusCode = statusCode;
    this.attempts = attempts;
  }
}

export type DispatchPhaseTrace = {
  handlerStartedAt: number | null;
  headersAt: number | null;
  phase: RequestWaitPhase;
};

export function createDispatchPhaseTrace(): DispatchPhaseTrace {
  return { handlerStartedAt: null, headersAt: null, phase: "before_handler" };
}

export function resetRoutingStateForTests(): void {
  stickyMap.clear();
  connectionEpoch += 1;
  connectionInflight.clear();
}

export function connectionInflightCount(connectionId: string): number {
  return connectionInflight.get(connectionId) ?? 0;
}

export function deriveMessageHash(body: unknown): string | null {
  const turns = normalizeTurns(body);
  let text = "";
  if (turns) {
    const first = turns.find((turn) => turn?.role === "user");
    if (typeof first?.content === "string") {
      text = first.content;
    } else if (Array.isArray(first?.content)) {
      text = first.content
        .filter((part): part is { text?: unknown } => Boolean(part) && typeof part === "object")
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("");
    }
  } else if (body && typeof body === "object" && "prompt" in body && typeof body.prompt === "string") {
    text = body.prompt;
  }
  return text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : null;
}

export function orderPool(
  members: PublishedMember[],
  options: { lkgpConnectionId?: string; stickyConnectionId?: string },
): PublishedMember[] {
  return promote(promote(members, options.lkgpConnectionId), options.stickyConnectionId);
}

export async function dispatchRouted(
  store: AdminStore,
  providers: Map<string, ProviderHandler>,
  capability: RoutedCapability,
  request: { body: unknown; headers: Record<string, string>; signal: AbortSignal },
  clientAbort: AbortSignal,
  onAuthFailure?: (connectionId: string) => void,
  allowedSources?: ReadonlySet<string> | readonly ChannelSourceSpec[] | null,
  connectionMaxInflight = DEFAULT_CONNECTION_MAX_INFLIGHT,
  trace?: DispatchPhaseTrace,
): Promise<RoutedResult> {
  const requestModel = requestModelFromBody(request.body);
  const routeModel = store.resolveModelAlias(requestModel);
  const published = resolvePublishedMembers(store, routeModel, providers.keys());
  const members = allowedSources
    ? Array.isArray(allowedSources)
      ? published.filter((member) => memberMatchesChannelSources(member, allowedSources))
      : published.filter((member) => (allowedSources as ReadonlySet<string>).has(member.providerId))
    : published;
  if (members.length === 0) {
    if (allowedSources && published.length > 0) {
      throw new RouteError(403, "provider not available");
    }
    throw new RouteError(404, `unknown model: ${requestModel}`);
  }

  const hash = deriveMessageHash(request.body);
  const sticky = hash ? stickyMap.get(hash) : undefined;
  const stickyConnectionId =
    sticky && sticky.expiresAt > Date.now() && members.some((member) => member.connectionId === sticky.connectionId)
      ? sticky.connectionId
      : undefined;
  const lkgp = store.getLkgp(routeModel);
  const ordered = orderPool(members, {
    lkgpConnectionId: lkgp?.connectionId,
    stickyConnectionId,
  }).filter((member) => member.keepaliveStatus !== "needs_reauth");
  if (ordered.length === 0) {
    throw new RouteError(404, `unknown model: ${requestModel}`);
  }

  let lastError = "no healthy connection served the model";
  let attempted = 0;
  let eligible = 0;
  let skippedFull = 0;
  let lastExchange: HttpExchange | undefined;
  let lastMember: PublishedMember | undefined;
  let surfacedHeadersAt: number | null = null;
  let surfacedHandlerStartedAt: number | null = null;
  const attempts: RequestAttemptRecord[] = [];
  const limit =
    Number.isInteger(connectionMaxInflight) && connectionMaxInflight > 0
      ? connectionMaxInflight
      : DEFAULT_CONNECTION_MAX_INFLIGHT;
  // The previous retryable body stays unread while the next handler runs.
  // Client abort has to cancel it here: the handler may not return for a long
  // time, and leaving the body open keeps the slot and turns later requests into 429.
  let pendingDiscard: Promise<void> = Promise.resolve();
  const dropHeld = (): void => {
    const exchange = lastExchange;
    lastExchange = undefined;
    if (!exchange) {
      return;
    }
    const discarded = discardExchange(exchange);
    pendingDiscard = pendingDiscard.then(() => discarded);
  };
  const onClientAbort = (): void => {
    dropHeld();
  };
  if (!clientAbort.aborted) {
    clientAbort.addEventListener("abort", onClientAbort);
  }
  try {
    for (const member of ordered) {
      if (clientAbort.aborted) {
        dropHeld();
        await pendingDiscard;
        throw new RouteError(499, "aborted", attempts);
      }
      const handler = providers.get(member.providerId)?.[capability];
      if (!handler) {
        lastError = "capability not supported";
        continue;
      }
      eligible += 1;
      const release = acquireConnection(member.connectionId, limit);
      if (!release) {
        skippedFull += 1;
        continue;
      }
      attempted += 1;
      const connection: ProviderConnection = {
        connectionId: member.connectionId,
        providerId: member.providerId,
        credentials: member.credentials,
        settings: member.settings,
      };
      const attemptStarted = Date.now();
      if (trace) {
        trace.handlerStartedAt = attemptStarted;
        trace.headersAt = null;
        trace.phase = "waiting_headers";
      }
      let leased = false;
      let current: HttpExchange | undefined;
      try {
        const upstream = await handler(
          {
            body: rewriteBody(request.body, member.modelId, capability),
            headers: request.headers,
            signal: request.signal,
          },
          connection,
        );
        const headersAt = Date.now();
        if (trace) {
          trace.headersAt = headersAt;
          trace.phase = "waiting_first_byte";
        }
        const held = holdConnection(upstream, release);
        // `current` owns the body until it is handed to lastExchange or the caller.
        // A retryable status does not free the slot. holdConnection releases only after cancel or read.
        leased = true;
        current = held;
        attempts.push({
          seq: attempts.length + 1,
          providerId: member.providerId,
          connectionId: member.connectionId,
          upstreamModel: reportedUpstreamModel(held, member.modelId),
          status: held.status,
          durationMs: Date.now() - attemptStarted,
          error: held.status >= 400 ? `upstream ${held.status}` : null,
        });
        if (isTerminalClientError(held.status)) {
          dropHeld();
          await pendingDiscard;
          current = undefined;
          return routed(held, requestModel, member, attempts);
        }
        if (isRetryableStatus(held.status)) {
          if (held.status === 401 || held.status === 403) {
            onAuthFailure?.(member.connectionId);
          }
          lastError = `upstream ${held.status}`;
          dropHeld();
          await pendingDiscard;
          lastExchange = held;
          current = undefined;
          lastMember = member;
          surfacedHeadersAt = headersAt;
          surfacedHandlerStartedAt = attemptStarted;
          if (hash && stickyConnectionId === member.connectionId) {
            clearStickyBinding(hash);
          }
          continue;
        }
        if (held.status >= 200 && held.status < 300) {
          dropHeld();
          await pendingDiscard;
          store.setLkgp(routeModel, member.providerId, member.connectionId);
          if (hash) {
            recordStickyBinding(hash, member.connectionId);
          }
          current = undefined;
          return routed(held, requestModel, member, attempts);
        }
        dropHeld();
        await pendingDiscard;
        current = undefined;
        return routed(held, requestModel, member, attempts);
      } catch (error) {
        if (current) {
          const orphan = current;
          current = undefined;
          await discardExchange(orphan);
        } else if (!leased) {
          release();
        }
        if (clientAbort.aborted || (isAbortError(error) && clientAbort.aborted)) {
          // handler() was entered. Keep this attempt so a client abort is not stored
          // as attempt_count=0 / provider_id=null. Abort before the call stays empty.
          attempts.push({
            seq: attempts.length + 1,
            providerId: member.providerId,
            connectionId: member.connectionId,
            upstreamModel: member.modelId,
            status: null,
            durationMs: Date.now() - attemptStarted,
            error: "aborted",
          });
          dropHeld();
          await pendingDiscard;
          throw new RouteError(499, "aborted", attempts);
        }
        lastError = error instanceof Error ? error.message : String(error);
        attempts.push({
          seq: attempts.length + 1,
          providerId: member.providerId,
          connectionId: member.connectionId,
          upstreamModel: member.modelId,
          status: null,
          durationMs: Date.now() - attemptStarted,
          error: redactLogError(lastError),
        });
        if (hash && stickyConnectionId === member.connectionId) {
          clearStickyBinding(hash);
        }
      }
    }
    if (attempted === 0) {
      if (eligible > 0 && skippedFull === eligible) {
        throw new RouteError(429, "too many requests in flight", attempts);
      }
      throw new RouteError(404, lastError, attempts);
    }
    if (lastExchange) {
      const exchange = lastExchange;
      lastExchange = undefined;
      // The exchange we return belongs to the earlier attempt. The failed attempt
      // overwrote both timestamps; put them back together.
      if (trace) {
        trace.handlerStartedAt = surfacedHandlerStartedAt;
        trace.headersAt = surfacedHeadersAt;
        trace.phase = surfacedHeadersAt === null ? "waiting_headers" : "waiting_first_byte";
      }
      return routed(exchange, requestModel, lastMember, attempts);
    }
    throw new RouteError(503, `no healthy connection served the model: ${lastError}`, attempts);
  } finally {
    clientAbort.removeEventListener("abort", onClientAbort);
    if (lastExchange) {
      dropHeld();
      await pendingDiscard;
    }
  }
}

function acquireConnection(connectionId: string, limit: number): (() => void) | null {
  const current = connectionInflight.get(connectionId) ?? 0;
  if (current >= limit) {
    return null;
  }
  connectionInflight.set(connectionId, current + 1);
  const epoch = connectionEpoch;
  let released = false;
  return () => {
    if (released || epoch !== connectionEpoch) {
      return;
    }
    released = true;
    const next = (connectionInflight.get(connectionId) ?? 1) - 1;
    if (next <= 0) {
      connectionInflight.delete(connectionId);
    } else {
      connectionInflight.set(connectionId, next);
    }
  };
}

function holdConnection(exchange: HttpExchange, release: () => void): HttpExchange {
  if (!exchange.body) {
    release();
    return exchange;
  }
  const source = exchange.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelling = false;
  let released = false;
  const finish = () => {
    if (released) {
      return;
    }
    released = true;
    release();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        reader ??= source.getReader();
        const { done, value } = await reader.read();
        if (done) {
          try {
            controller.close();
          } catch {
            // The consumer may already be closing this branch.
          }
          if (!cancelling) {
            finish();
          }
          return;
        }
        if (value) {
          controller.enqueue(value);
        }
      } catch (error) {
        if (!cancelling) {
          finish();
        }
        try {
          controller.error(error);
        } catch {
          // Cancel won the race with this read.
        }
      }
    },
    async cancel(reason) {
      cancelling = true;
      try {
        if (reader) {
          await reader.cancel(reason);
        } else {
          await source.cancel(reason);
        }
      } finally {
        finish();
      }
    },
  });
  return { ...exchange, body };
}

function routed(
  exchange: HttpExchange,
  requestModel: string,
  member: PublishedMember | undefined,
  attempts: RequestAttemptRecord[],
): RoutedResult {
  return {
    exchange,
    requestModel,
    upstreamModel: reportedUpstreamModel(exchange, member?.modelId) ?? attempts.at(-1)?.upstreamModel ?? null,
    providerId: member?.providerId ?? attempts.at(-1)?.providerId ?? null,
    connectionId: member?.connectionId ?? attempts.at(-1)?.connectionId ?? null,
    attempts,
  };
}

function reportedUpstreamModel(exchange: HttpExchange, catalogModelId: string | undefined): string | null {
  const reported = exchange.upstreamModel?.trim();
  if (reported) return reported;
  return catalogModelId ?? null;
}

function requestModelFromBody(body: unknown): string {
  if (!body || typeof body !== "object" || !("model" in body)) {
    throw new RouteError(400, "model is required");
  }
  const model = body.model;
  if (typeof model !== "string" || !model.trim()) {
    throw new RouteError(400, "model is required");
  }
  return model.trim();
}

function rewriteBody(body: unknown, upstreamModelId: string, capability: RoutedCapability): unknown {
  const rewritten =
    !body || typeof body !== "object" || Array.isArray(body)
      ? { model: upstreamModelId }
      : { ...body, model: upstreamModelId };
  if (capability !== "chatCompletions" || !("stream" in rewritten) || rewritten.stream !== true) {
    return rewritten;
  }
  const current = "stream_options" in rewritten ? rewritten.stream_options : undefined;
  const streamOptions: Record<string, unknown> = {};
  if (current && typeof current === "object" && !Array.isArray(current)) {
    for (const [key, value] of Object.entries(current)) {
      streamOptions[key] = value;
    }
  }
  return { ...rewritten, stream_options: { ...streamOptions, include_usage: true } };
}

async function discardExchange(exchange: HttpExchange | undefined): Promise<void> {
  if (!exchange?.body) {
    return;
  }
  try {
    await exchange.body.cancel();
  } catch {
    // The discarded attempt may already be closed.
  }
}

function promote(members: PublishedMember[], connectionId: string | undefined): PublishedMember[] {
  if (!connectionId) {
    return members;
  }
  const index = members.findIndex((member) => member.connectionId === connectionId);
  if (index <= 0) {
    return members;
  }
  const next = members.slice();
  const [hit] = next.splice(index, 1);
  if (hit) {
    next.unshift(hit);
  }
  return next;
}

function normalizeTurns(body: unknown): Array<{ role?: string; content?: unknown }> | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const record = body as { messages?: unknown; input?: unknown };
  if (Array.isArray(record.messages) && record.messages.length > 0) {
    return record.messages as Array<{ role?: string; content?: unknown }>;
  }
  if (typeof record.input === "string" && record.input.length > 0) {
    return [{ role: "user", content: record.input }];
  }
  if (Array.isArray(record.input) && record.input.length > 0) {
    return record.input.map((item) => {
      if (typeof item === "string") {
        return { role: "user", content: item };
      }
      if (item && typeof item === "object" && "type" in item && item.type === "user_input") {
        return { role: "user", content: (item as { content?: unknown }).content };
      }
      return item as { role?: string; content?: unknown };
    });
  }
  return null;
}

function recordStickyBinding(hash: string, connectionId: string): void {
  evictSticky();
  stickyMap.set(hash, { connectionId, expiresAt: Date.now() + STICKY_TTL_MS });
}

function clearStickyBinding(hash: string): void {
  stickyMap.delete(hash);
}

function evictSticky(): void {
  const now = Date.now();
  for (const [key, entry] of stickyMap) {
    if (entry.expiresAt <= now) {
      stickyMap.delete(key);
    }
  }
  while (stickyMap.size > STICKY_MAX_ENTRIES) {
    const oldest = stickyMap.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    stickyMap.delete(oldest);
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 409 || status === 429 || status >= 500;
}

function isTerminalClientError(status: number): boolean {
  return status === 400 || status === 404;
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}
