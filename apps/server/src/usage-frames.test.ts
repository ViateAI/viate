import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseAnthropicUsage,
  parseOpenAIChatUsage,
  parseOpenAIResponsesUsage,
  type RequestUsage,
} from "@viateai/sdk";
import { frameJson, frameSse, tapExchange } from "./usage-frames.js";

describe("frameJson", () => {
  it("wraps a parsed JSON object as a single frame", () => {
    assert.deepEqual(frameJson(`{"usage":{"prompt_tokens":3}}`), [{ usage: { prompt_tokens: 3 } }]);
  });

  it("returns no frames for invalid JSON", () => {
    assert.deepEqual(frameJson("{"), []);
  });
});

describe("frameSse", () => {
  it("parses data frames and skips [DONE]", () => {
    const text = [
      "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}",
      "",
      "data: {\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":1}}",
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const frames = frameSse(text);
    assert.equal(frames.length, 2);
    assert.deepEqual(parseOpenAIChatUsage(frames), {
      inputTokens: 9,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("preserves usage frames even when stream exceeds SSE frame cap", () => {
    const lines: string[] = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}',
      "",
    ];
    for (let i = 0; i < 100; i += 1) {
      lines.push(`data: {"type":"content_block_delta","delta":{"text":"token_${i}"}}`, "");
    }
    lines.push('data: {"type":"message_delta","usage":{"output_tokens":25}}', "", "data: [DONE]", "");
    const frames = frameSse(lines.join("\n"));
    const anthropicUsage = parseAnthropicUsage(frames);
    assert.deepEqual(anthropicUsage, {
      inputTokens: 65,
      outputTokens: 25,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
    });
  });
  it("preserves nested Responses usage after the SSE frame cap", () => {
    const lines: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      lines.push(`data: {"type":"response.output_text.delta","delta":"token_${i}"}`, "");
    }
    lines.push(
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":40,"output_tokens":12,"input_tokens_details":{"cached_tokens":15}}}}',
      "",
    );
    for (let i = 0; i < 100; i += 1) {
      lines.push(`data: {"type":"response.output_text.delta","delta":"after_${i}"}`, "");
    }
    lines.push("data: [DONE]", "");
    const frames = frameSse(lines.join("\n"));
    assert.deepEqual(parseOpenAIResponsesUsage(frames), {
      inputTokens: 40,
      outputTokens: 12,
      cacheReadTokens: 15,
      cacheWriteTokens: 0,
    });
  });
});

describe("tapExchange", () => {
  it("tees the body so the client copy matches the tap copy", async () => {
    const text = JSON.stringify({
      usage: { prompt_tokens: 4, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } },
    });
    const { exchange, tap } = tapExchange({
      status: 200,
      headers: { "content-type": "application/json" },
      body: streamOf(text),
      parseUsage: parseOpenAIChatUsage,
    });
    assert.ok(exchange.body);
    const [client, result] = await Promise.all([new Response(exchange.body).text(), tap]);
    assert.equal(client, text);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.usage, {
      inputTokens: 4,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
    });
    assert.deepEqual(result.responseBody, JSON.parse(text));
  });

  it("keeps SSE bytes intact while framing usage from data lines", async () => {
    const text = "data: {\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n";
    const { exchange, tap } = tapExchange({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: streamOf(text),
      parseUsage: parseOpenAIChatUsage,
    });
    const [client, result] = await Promise.all([new Response(exchange.body).text(), tap]);
    assert.equal(client, text);
    assert.deepEqual(result.usage, {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    assert.equal(result.responseBody, text);
  });

  it("returns missing usage when parseUsage is omitted", async () => {
    const { exchange, tap } = tapExchange({
      status: 200,
      headers: { "content-type": "application/json" },
      body: streamOf(`{"ok":true}`),
    });
    await new Response(exchange.body).text();
    const result = await tap;
    assert.equal(result.usage, null);
  });

  it("parses OpenAI chat, Responses, and Anthropic usage when parseUsage is omitted", async () => {
    const chat = await tapJson({ usage: { prompt_tokens: 3, completion_tokens: 4 } });
    assert.deepEqual(chat.usage, {
      inputTokens: 3,
      outputTokens: 4,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    const responses = await tapJson({ usage: { input_tokens: 40, output_tokens: 2 } });
    assert.deepEqual(responses.usage, {
      inputTokens: 40,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    const anthropic = await tapJson({
      type: "message_start",
      message: { usage: { input_tokens: 7, output_tokens: 1 } },
    });
    assert.deepEqual(anthropic.usage, {
      inputTokens: 7,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("does not replace an explicit null parser with the host fallback", async () => {
    const { exchange, tap } = tapExchange({
      status: 200,
      headers: { "content-type": "application/json" },
      body: streamOf(JSON.stringify({ usage: { prompt_tokens: 9, completion_tokens: 4 } })),
      parseUsage: () => null,
    });
    await new Response(exchange.body).text();
    const result = await tap;
    assert.equal(result.usage, null);
  });

  it("marks an upstream read error without keeping the error text", async () => {
    const marker = "response-body-marker";
    const { exchange, tap } = tapExchange({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: new ReadableStream({
        start(controller) {
          controller.error(new Error(`reset ${marker} crate-77b1`));
        },
      }),
    });
    await new Response(exchange.body).text().catch(() => undefined);
    const result = await tap;
    assert.equal(result.readFailure, "upstream");
    assert.equal(result.ttfbMs, null);
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(JSON.stringify(result).includes("crate-77b1"), false);
  });

  it("marks client abort and core timeout separately from a normal end", async () => {
    const client = new AbortController();
    const clientTap = tapExchange(
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: new ReadableStream({
          start(controller) {
            const fail = () => controller.error(Object.assign(new Error("secret-client-body"), { name: "AbortError" }));
            if (client.signal.aborted) {
              fail();
            } else {
              client.signal.addEventListener("abort", fail, { once: true });
            }
          },
        }),
      },
      Date.now(),
      { client: client.signal },
    );
    client.abort();
    await new Response(clientTap.exchange.body).text().catch(() => undefined);
    assert.equal((await clientTap.tap).readFailure, "client");

    const core = AbortSignal.abort();
    const coreTap = tapExchange(
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: new ReadableStream({
          start(controller) {
            controller.error(Object.assign(new Error("secret-timeout-body"), { name: "TimeoutError" }));
          },
        }),
      },
      Date.now(),
      { core },
    );
    await new Response(coreTap.exchange.body).text().catch(() => undefined);
    const coreResult = await coreTap.tap;
    assert.equal(coreResult.readFailure, "core_timeout");
    assert.equal(JSON.stringify(coreResult).includes("secret-timeout-body"), false);

    const eof = tapExchange({
      status: 200,
      headers: { "content-type": "application/json" },
      body: streamOf(`{"ok":true}`),
    });
    await new Response(eof.exchange.body).text();
    assert.equal((await eof.tap).readFailure, null);
  });

  it("cancels the source when the client stream is cancelled and finishes the tap", async () => {
    let cancels = 0;
    const { promise: released, resolve: finishCancel } = Promise.withResolvers<void>();
    const text = "{\"error\":\"unavailable\"}";
    const { exchange, tap } = tapExchange({
      status: 503,
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
        },
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          cancels += 1;
          return released;
        },
      }),
    });
    assert.ok(exchange.body);
    const reader = exchange.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    let settled = false;
    const pending = reader.cancel().then(() => {
      settled = true;
    });
    const started = Date.now();
    while (cancels < 1 && Date.now() - started < 2000) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(cancels, 1);
    assert.equal(settled, false);
    finishCancel();
    await pending;
    const result = await tap;
    assert.equal(result.text, text);
    assert.equal(cancels, 1);
  });

  it("does not parse an unfinished SSE usage frame when the upstream resets", async () => {
    const unfinished = 'data: {"usage":{"prompt_tokens":500,"completion_tokens":100}}\n';
    const complete = 'data: {"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n';
    const reset = await tapSse(complete + unfinished, "reset");
    assert.deepEqual(reset.usage, {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    const onlyUnfinished = await tapSse(unfinished, "reset");
    assert.equal(onlyUnfinished.usage, null);
  });

  it("parses an unfinished SSE usage frame when the stream ends cleanly", async () => {
    const unfinished = 'data: {"usage":{"prompt_tokens":500,"completion_tokens":100}}\n';
    const ended = await tapSse(unfinished, "eof");
    assert.deepEqual(ended.usage, {
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });
});

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function tapJson(body: unknown): Promise<{ usage: RequestUsage | null }> {
  const { exchange, tap } = tapExchange({
    status: 200,
    headers: { "content-type": "application/json" },
    body: streamOf(JSON.stringify(body)),
  });
  return Promise.all([new Response(exchange.body).text(), tap]).then(([, result]) => result);
}

function tapSse(text: string, ending: "reset" | "eof"): Promise<{ usage: RequestUsage | null }> {
  const bytes = new TextEncoder().encode(text);
  let delivered = false;
  const { exchange, tap } = tapExchange({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (delivered) {
          controller.error(new Error("reset"));
          return;
        }
        delivered = true;
        controller.enqueue(bytes);
        if (ending === "eof") {
          controller.close();
        }
      },
    }),
    parseUsage: parseOpenAIChatUsage,
  });
  const client = new Response(exchange.body).text().then(
    () => undefined,
    () => undefined,
  );
  return Promise.all([client, tap]).then(([, result]) => result);
}
