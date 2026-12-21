import {
  parseAnthropicUsage,
  parseGoogleInteractionsUsage,
  parseOpenAIChatUsage,
  parseOpenAIResponsesUsage,
  type HttpExchange,
  type RequestUsage,
} from "@viateai/sdk";

export const PAYLOAD_MAX_BYTES = 1_048_576;

export type TapResult = {
  text: string;
  usage: RequestUsage | null;
  truncated: boolean;
  ttfbMs: number | null;
  responseBody: unknown;
  readFailure: TapReadFailure | null;
};

export type TapReadFailure = "client" | "core_timeout" | "upstream";

type TapSignals = {
  client?: AbortSignal;
  core?: AbortSignal;
};

const SSE_FRAME_CAP = 64;

export function frameJson(text: string): unknown[] {
  if (!text.trim()) {
    return [];
  }
  try {
    return [JSON.parse(text) as unknown];
  } catch {
    return [];
  }
}

export function frameSse(text: string): unknown[] {
  const frames: unknown[] = [];
  drainSse(text, frames, true);
  return frames;
}

export function tapExchange(
  exchange: HttpExchange,
  startedAt = Date.now(),
  signals?: TapSignals,
): {
  exchange: HttpExchange;
  tap: Promise<TapResult>;
} {
  if (!exchange.body) {
    return {
      exchange,
      tap: Promise.resolve({
        text: "",
        usage: null,
        truncated: false,
        ttfbMs: null,
        responseBody: null,
        readFailure: null,
      }),
    };
  }
  // tee() keeps the source open until both branches cancel. The usage reader
  // would hold a forwarded body, and its connection slot, after the client
  // disconnects. This stream is the only reader: cancelling it cancels the
  // source, and the usage reader stops with the bytes already forwarded.
  const source = exchange.body;
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let probeController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let probeClosed = false;
  let cancelled = false;
  const finishProbe = () => {
    if (probeClosed) {
      return;
    }
    probeClosed = true;
    try {
      probeController?.close();
    } catch {
      // The usage reader may already have stopped.
    }
  };
  // close() is a normal EOF and flushes a trailing SSE frame. A reset or
  // client cancel must error the probe so that unfinished frame is not parsed.
  const failProbe = (reason: unknown) => {
    if (probeClosed) {
      return;
    }
    probeClosed = true;
    const error = reason instanceof Error ? reason : new Error("aborted");
    try {
      probeController?.error(error);
    } catch {
      // The usage reader may already have stopped.
    }
  };
  const probe = new ReadableStream<Uint8Array>({
    start(controller) {
      probeController = controller;
    },
    cancel() {
      probeClosed = true;
    },
  });
  const client = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        sourceReader ??= source.getReader();
        const { done, value } = await sourceReader.read();
        if (cancelled) {
          return;
        }
        if (done) {
          try {
            controller.close();
          } catch {
            // The client may already be closing this branch.
          }
          finishProbe();
          return;
        }
        if (value) {
          controller.enqueue(value);
          if (!probeClosed) {
            try {
              probeController?.enqueue(value);
            } catch {
              probeClosed = true;
            }
          }
        }
      } catch (error) {
        if (cancelled) {
          return;
        }
        failProbe(error);
        try {
          controller.error(error);
        } catch {
          // Cancel won the race with this read.
        }
      }
    },
    async cancel(reason) {
      cancelled = true;
      failProbe(reason);
      try {
        if (sourceReader) {
          await sourceReader.cancel(reason);
        } else {
          await source.cancel(reason);
        }
      } catch {
        // The source may already be closed.
      }
    },
  });
  return {
    exchange: { ...exchange, body: client },
    tap: consumeTap(probe, exchange, startedAt, signals),
  };
}
async function consumeTap(
  body: ReadableStream<Uint8Array>,
  exchange: HttpExchange,
  startedAt: number,
  signals?: TapSignals,
): Promise<TapResult> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const stored: Uint8Array[] = [];
  let storedBytes = 0;
  let truncated = false;
  let ttfbMs: number | null = null;
  let readFailure: TapReadFailure | null = null;
  let decoded = "";
  const sse = isSse(exchange.headers["content-type"]);
  const frames: unknown[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      if (ttfbMs === null) {
        ttfbMs = Date.now() - startedAt;
      }
      if (!truncated) {
        const remaining = PAYLOAD_MAX_BYTES - storedBytes;
        if (value.byteLength <= remaining) {
          stored.push(value);
          storedBytes += value.byteLength;
        } else {
          if (remaining > 0) {
            stored.push(value.slice(0, remaining));
            storedBytes += remaining;
          }
          truncated = true;
        }
      }
      if (sse) {
        decoded += decoder.decode(value, { stream: true });
        decoded = drainSse(decoded, frames);
      }
    }
    if (sse) {
      decoded += decoder.decode();
      drainSse(decoded, frames, true);
    }
  } catch (error) {
    readFailure = readFailureOf(error, signals);
  }

  const text = Buffer.concat(stored.map((chunk) => Buffer.from(chunk))).toString("utf8");
  const parsedFrames = sse ? frames : frameJson(text);
  let usage: RequestUsage | null = null;
  if (exchange.parseUsage) {
    try {
      usage = exchange.parseUsage(parsedFrames);
    } catch {
      usage = null;
    }
  } else {
    usage =
      parseOpenAIChatUsage(parsedFrames) ??
      parseOpenAIResponsesUsage(parsedFrames) ??
      parseAnthropicUsage(parsedFrames) ??
      parseGoogleInteractionsUsage(parsedFrames);
  }
  let responseBody: unknown = text;
  if (!sse) {
    responseBody = parsedFrames[0] ?? text;
  }
  return { text, usage, truncated, ttfbMs, responseBody, readFailure };
}

function readFailureOf(error: unknown, signals: TapSignals | undefined): TapReadFailure {
  if (signals?.client?.aborted) {
    return "client";
  }
  if (signals?.core?.aborted) {
    return "core_timeout";
  }
  const name = errorName(error);
  if (name === "TimeoutError") {
    return "core_timeout";
  }
  if (name === "AbortError") {
    return "client";
  }
  return "upstream";
}

function errorName(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "name" in error && typeof error.name === "string") {
    return error.name;
  }
  return null;
}

function isSse(contentType: string | undefined): boolean {
  return typeof contentType === "string" && contentType.toLowerCase().includes("text/event-stream");
}

function drainSse(buffer: string, frames: unknown[], flush = false): string {
  let remaining = buffer;
  for (;;) {
    const split = remaining.search(/\r?\n\r?\n/);
    if (split === -1) {
      if (flush && remaining.trim()) {
        pushSseFrames(remaining, frames);
      }
      return flush ? "" : remaining;
    }
    const match = remaining.slice(split).match(/^\r?\n\r?\n/);
    const gap = match?.[0].length ?? 2;
    pushSseFrames(remaining.slice(0, split), frames);
    remaining = remaining.slice(split + gap);
  }
}

function hasUsageInfo(frame: unknown): boolean {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return false;
  }
  const record = frame as Record<string, unknown>;
  if (record.usage && typeof record.usage === "object") {
    return true;
  }
  if (
    record.response &&
    typeof record.response === "object" &&
    !Array.isArray(record.response) &&
    (record.response as Record<string, unknown>).usage &&
    typeof (record.response as Record<string, unknown>).usage === "object"
  ) {
    return true;
  }
  if (
    record.message &&
    typeof record.message === "object" &&
    !Array.isArray(record.message) &&
    (record.message as Record<string, unknown>).usage &&
    typeof (record.message as Record<string, unknown>).usage === "object"
  ) {
    return true;
  }
  if (
    record.interaction &&
    typeof record.interaction === "object" &&
    !Array.isArray(record.interaction) &&
    (record.interaction as Record<string, unknown>).usage &&
    typeof (record.interaction as Record<string, unknown>).usage === "object"
  ) {
    return true;
  }
  return false;
}

function pushSseFrames(block: string, frames: unknown[]): void {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  const data = dataLines.join("\n");
  if (!data || data === "[DONE]") {
    return;
  }
  try {
    frames.push(JSON.parse(data) as unknown);
    if (frames.length > SSE_FRAME_CAP) {
      const evictIndex = frames.findIndex((frame) => !hasUsageInfo(frame));
      if (evictIndex !== -1) {
        frames.splice(evictIndex, 1);
      } else {
        frames.shift();
      }
    }
  } catch {
    // Non-JSON data frames are ignored for usage parsing.
  }
}
