import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseGoogleInteractionsUsage, type HttpExchange, type ProviderHandler } from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import { deriveDefaultEndpointTypes, parseAdvertisedEndpointTypes, parseRequiredEndpointTypes } from "./endpoints.js";
import { deriveMessageHash, resetRoutingStateForTests } from "./routing.js";
import { AdminStore } from "./store.js";
import { issueClient, seedTestAdmin, testAdminAccount, zeroModelPrices } from "./test-support.js";
import { estimateInputTokens, estimateOutputHoldTokens, estimateOutputTokens } from "./usage-estimate.js";
import { frameSse, tapExchange } from "./usage-frames.js";
import type { PluginOperator } from "./admin.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

describe("Google Interactions native routes and governance", () => {
  const closers: Array<() => Promise<void>> = [];

  after(async () => {
    resetRoutingStateForTests();
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("matches /v1beta/interactions and /v1beta/interactions:createPerUserQuota literally and rejects :other with 404", async () => {
    const seenBodies: unknown[] = [];
    const { app, store, secret } = await openGateway(closers, {
      providers: [
        interactionsProvider("google-ai-ultra", (body) => {
          seenBodies.push(body);
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: streamOf(
              JSON.stringify({
                id: "int_1",
                status: "completed",
                steps: [
                  { type: "thought", signature: "sig_abc", summary: [{ type: "text", text: "plan" }] },
                  { type: "model_output", content: [{ type: "text", text: "ok" }] },
                ],
                usage: {
                  total_input_tokens: 15,
                  total_output_tokens: 5,
                  total_thought_tokens: 3,
                  total_cached_tokens: 4,
                },
              }),
            ),
            upstreamModel: "gemini-4-neon",
            parseUsage: parseGoogleInteractionsUsage,
          };
        }),
      ],
    });
    publish(store, "google-ai-ultra", "gemini-4-neon");

    const nativePayload = {
      model: "gemini-4-neon",
      store: false,
      system_instruction: "be concise",
      generation_config: { thinking_level: "high", max_output_tokens: 512 },
      input: [
        { type: "user_input", content: [{ type: "text", text: "hi" }] },
        { type: "thought", signature: "sig_prev" },
      ],
    };

    const resA = await app.inject({
      method: "POST",
      url: "/v1beta/interactions",
      headers: { authorization: `Bearer ${secret}` },
      payload: nativePayload,
    });
    assert.equal(resA.statusCode, 200);
    assert.equal(resA.json().steps[0].signature, "sig_abc");

    const resB = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { "x-goog-api-key": secret },
      payload: nativePayload,
    });
    assert.equal(resB.statusCode, 200);
    assert.equal(resB.json().id, "int_1");

    const resC = await app.inject({
      method: "POST",
      url: "/v1beta/interactions",
      headers: { "x-api-key": secret },
      payload: nativePayload,
    });
    assert.equal(resC.statusCode, 200);

    // Ensure no stream_options injected and native fields preserved
    assert.deepEqual(seenBodies[0], nativePayload);
    assert.deepEqual(seenBodies[1], nativePayload);

    // Literal colon escaping check: arbitrary :other must NOT match
    const resOther = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:other",
      headers: { authorization: `Bearer ${secret}` },
      payload: nativePayload,
    });
    assert.equal(resOther.statusCode, 404);
  });

  it("isolates x-goog-api-key to Interactions routes and rejects Web cookies and invalid keys with 401", async () => {
    const { app, store, secret, adminCookie } = await openGateway(closers, {
      providers: [
        {
          ...interactionsProvider("google-ai-ultra", () => ({
            status: 200,
            headers: { "content-type": "application/json" },
            body: streamOf(JSON.stringify({ id: "int_ok", status: "completed", steps: [] })),
          })),
          async chatCompletions() {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: streamOf(JSON.stringify({ id: "cmpl_ok", choices: [] })),
            };
          },
        },
      ],
    });
    publish(store, "google-ai-ultra", "gemini-4-neon");

    // /v1/* MUST reject x-goog-api-key
    const v1WithGoogKey = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "x-goog-api-key": secret },
      payload: { model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(v1WithGoogKey.statusCode, 401);

    // Interactions without key -> 401
    const noKey = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      payload: { model: "gemini-4-neon", input: [] },
    });
    assert.equal(noKey.statusCode, 401);

    // Interactions with invalid key -> 401
    const badKey = await app.inject({
      method: "POST",
      url: "/v1beta/interactions",
      headers: { "x-goog-api-key": "vt_invalid" },
      payload: { model: "gemini-4-neon", input: [] },
    });
    assert.equal(badKey.statusCode, 401);

    // Interactions with admin/portal web session cookie only -> 401
    const withCookie = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { cookie: adminCookie },
      payload: { model: "gemini-4-neon", input: [] },
    });
    assert.equal(withCookie.statusCode, 401);

    // Percent-encoded paths MUST NOT bypass auth or x-goog-api-key isolation
    for (const encoded of [
      { method: "POST" as const, url: "/v1beta/%69nteractions", payload: { model: "gemini-4-neon", input: [] } },
      { method: "POST" as const, url: "/%761beta/interactions", payload: { model: "gemini-4-neon", input: [] } },
      {
        method: "POST" as const,
        url: "/v1beta/interactions:createPerUserQuot%61",
        payload: { model: "gemini-4-neon", input: [] },
      },
      {
        method: "POST" as const,
        url: "/v1beta/%69nteractions:createPerUserQuota",
        payload: { model: "gemini-4-neon", input: [] },
      },
      {
        method: "POST" as const,
        url: "/%761/chat/completions",
        payload: { model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
      },
      {
        method: "POST" as const,
        url: "/%761/chat/completions",
        headers: { "x-goog-api-key": secret },
        payload: { model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
      },
      { method: "GET" as const, url: "/%761/models" },
      { method: "GET" as const, url: "/%761/user/balance" },
      { method: "GET" as const, url: "/%761/videos/vid_123" },
    ]) {
      const res = await app.inject(encoded);
      assert.equal(res.statusCode, 401, `Expected 401 for ${encoded.method} ${encoded.url}, got ${res.statusCode}`);
    }

    // Valid keys work with query parameters such as ?alt=sse
    const sseQueryA = await app.inject({
      method: "POST",
      url: "/v1beta/interactions?alt=sse",
      headers: { "x-goog-api-key": secret },
      payload: { model: "gemini-4-neon", input: [] },
    });
    assert.equal(sseQueryA.statusCode, 200);

    const sseQueryB = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota?alt=sse",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "gemini-4-neon", input: [] },
    });
    assert.equal(sseQueryB.statusCode, 200);
  });

  it("enforces channel rules, aliases, billing reservation/settlement, concurrency limits, and request logs", async () => {
    const seen: Array<{ model: unknown; providerId: string }> = [];
    const { app, store, adminCookie } = await openGateway(closers, {
      providers: [
        interactionsProvider("google-ai-ultra", (body) => {
          seen.push({ model: (body as Record<string, unknown>).model, providerId: "google-ai-ultra" });
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: streamOf(
              JSON.stringify({
                id: "int_billed",
                status: "completed",
                steps: [{ type: "model_output", content: [{ type: "text", text: "done" }] }],
                usage: {
                  total_input_tokens: 1_000_000,
                  total_output_tokens: 500_000,
                  total_thought_tokens: 500_000,
                  total_cached_tokens: 0,
                },
              }),
            ),
            upstreamModel: "gemini-4-neon",
          };
        }),
      ],
      modelPrices: {
        ready: true,
        lookup(modelId) {
          if (modelId === "neon-alias" || modelId === "gemini-4-neon") {
            return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 2_000_000_000 };
          }
          return null;
        },
      },
    });
    publish(store, "google-ai-ultra", "gemini-4-neon");
    store.upsertModelAlias("neon-alias", "gemini-4-neon");

    const allowedChannel = store.createChannel({
      name: "AliasOnly",
      ratio: "1",
      rule: { kind: "models", bindings: [{ providerId: "google-ai-ultra", modelId: "neon-alias" }] },
    });
    const richUser = store.createUser({ email: "rich@example.com", name: "Rich", password: "password1" });
    store.grantUsd(richUser.id, "10");
    store.setUserChannels(richUser.id, [allowedChannel.id]);
    const richKey = store.createApiKey("rich-key", richUser.id, allowedChannel.id);

    const brokeUser = store.createUser({ email: "broke@example.com", name: "Broke", password: "password1" });
    store.setUserChannels(brokeUser.id, [allowedChannel.id]);
    const brokeKey = store.createApiKey("broke-key", brokeUser.id, allowedChannel.id);

    // Unauthorized channel model -> 403
    const forbidden = await app.inject({
      method: "POST",
      url: "/v1beta/interactions",
      headers: { "x-goog-api-key": richKey.secret },
      payload: { model: "gemini-4-neon", input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }] },
    });
    assert.equal(forbidden.statusCode, 403);

    // Insufficient balance -> 402
    const insufficient = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { "x-goog-api-key": brokeKey.secret },
      payload: { model: "neon-alias", input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }] },
    });
    assert.equal(insufficient.statusCode, 402);

    // Alias succeeds, routes to target, bills $1 input + $2 output (500k output + 500k thought = 1M) = $3
    const ok = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { "x-goog-api-key": richKey.secret },
      payload: {
        model: "neon-alias",
        input: [{ type: "user_input", content: [{ type: "text", text: "hello" }] }],
      },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(seen, [{ model: "gemini-4-neon", providerId: "google-ai-ultra" }]);

    const log = await waitForInteractionsLog(store, 200);
    assert.equal(log.endpoint, "interactions");
    assert.equal(log.requestModel, "neon-alias");
    assert.equal(log.upstreamModel, "gemini-4-neon");
    assert.equal(log.inputTokens, 1_000_000);
    assert.equal(log.outputTokens, 1_000_000);

    const updatedUser = store.getUser(richUser.id);
    assert.equal(updatedUser?.balanceUsd, "7.00");

    // Admin requests filter accepts endpoint=interactions
    const adminList = await app.inject({
      method: "GET",
      url: "/api/admin/requests?endpoint=interactions",
      headers: { cookie: adminCookie },
    });
    assert.equal(adminList.statusCode, 200);
    const items = adminList.json().requests as Array<{ id: string; endpoint: string }>;
    assert.ok(items.some((row) => row.id === log.id && row.endpoint === "interactions"));

    // Admin plugins capabilities includes "interactions"
    const pluginsRes = await app.inject({
      method: "GET",
      url: "/api/admin/plugins",
      headers: { cookie: adminCookie },
    });
    assert.equal(pluginsRes.statusCode, 200);
    const ultraPlugin = (pluginsRes.json().plugins as Array<{ id: string; capabilities: string[] }>).find(
      (p) => p.id === "google-ai-ultra",
    );
    assert.ok(ultraPlugin?.capabilities.includes("interactions"));
  });

  it("enforces user max-inflight limit (429) and supports provider/model pinning on Interactions", async () => {
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const seenProviders: string[] = [];
    const { app, store, secret } = await openGateway(closers, {
      userMaxInflight: 1,
      providers: [
        interactionsProvider("alpha", async () => {
          seenProviders.push("alpha");
          entered.resolve();
          await release.promise;
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: streamOf(JSON.stringify({ id: "int_a", status: "completed", steps: [] })),
          };
        }),
        interactionsProvider("beta", () => {
          seenProviders.push("beta");
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: streamOf(JSON.stringify({ id: "int_b", status: "completed", steps: [] })),
          };
        }),
      ],
    });
    publish(store, "alpha", "gemini-4-neon");
    publish(store, "beta", "gemini-4-neon");

    // Pin to beta first
    const pinned = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "beta/gemini-4-neon", input: [] },
    });
    assert.equal(pinned.statusCode, 200);
    assert.deepEqual(seenProviders, ["beta"]);

    // Hold 1 request in flight on alpha, verify 2nd gets 429
    const inflight = app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "alpha/gemini-4-neon", input: [] },
    });
    await entered.promise;
    const rejected = await app.inject({
      method: "POST",
      url: "/v1beta/interactions",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "beta/gemini-4-neon", input: [] },
    });
    assert.equal(rejected.statusCode, 429);
    release.resolve();
    const completed = await inflight;
    assert.equal(completed.statusCode, 200);
  });

  it("returns 404 capability not supported when provider does not implement interactions", async () => {
    const { app, store, secret } = await openGateway(closers, {
      providers: [
        {
          id: "openai-only",
          async chatCompletions() {
            return { status: 200, headers: { "content-type": "application/json" }, body: streamOf("{}") };
          },
        },
      ],
    });
    publish(store, "openai-only", "gpt-5");

    const res = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "gpt-5", input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }] },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.message, "capability not supported");
  });

  it("preserves upstream error status, Retry-After header, and native Google error body", async () => {
    const rawError = JSON.stringify({
      error: { code: 429, message: "Quota exceeded for metric", status: "RESOURCE_EXHAUSTED" },
    });
    const { app, store, secret } = await openGateway(closers, {
      providers: [
        interactionsProvider("google-ai-ultra", () => ({
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "37" },
          body: streamOf(rawError),
          upstreamModel: "gemini-4-neon",
        })),
      ],
    });
    publish(store, "google-ai-ultra", "gemini-4-neon");

    const res = await app.inject({
      method: "POST",
      url: "/v1beta/interactions:createPerUserQuota",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "gemini-4-neon", input: [] },
    });
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["retry-after"], "37");
    assert.equal(res.body, rawError);
  });

  it("preserves interaction.completed usage across >64 SSE frames and falls back via host parser", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      lines.push(
        `data: ${JSON.stringify({ event_type: "step.delta", index: 0, delta: { type: "text", text: `chunk_${i}` } })}`,
        "",
      );
    }
    lines.push(
      `data: ${JSON.stringify({
        event_type: "interaction.completed",
        interaction: {
          id: "int_long",
          status: "completed",
          usage: {
            total_input_tokens: 900,
            total_output_tokens: 150,
            total_thought_tokens: 50,
            total_cached_tokens: 300,
          },
        },
      })}`,
      "",
    );
    for (let i = 0; i < 80; i += 1) {
      lines.push(`data: ${JSON.stringify({ event_type: "heartbeat", seq: i })}`, "");
    }
    const sse = lines.join("\n");
    const frames = frameSse(sse);
    assert.deepEqual(parseGoogleInteractionsUsage(frames), {
      inputTokens: 900,
      outputTokens: 200,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
    });

    // Also verify tapExchange host fallback (when parseUsage is omitted)
    const { exchange, tap } = tapExchange({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: streamOf(sse),
    });
    await new Response(exchange.body).text();
    const tapped = await tap;
    assert.deepEqual(tapped.usage, {
      inputTokens: 900,
      outputTokens: 200,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
    });
  });

  it("derives sticky message hash from Interactions user_input steps and estimates input/output/hold tokens", () => {
    const hashA = deriveMessageHash({
      model: "gemini-4-neon",
      input: [
        { type: "user_input", content: [{ type: "text", text: "first turn prompt" }] },
        { type: "model_output", content: [{ type: "text", text: "reply" }] },
      ],
    });
    const hashB = deriveMessageHash({
      model: "gemini-4-neon",
      input: [
        { type: "user_input", content: [{ type: "text", text: "first turn prompt" }] },
        { type: "model_output", content: [{ type: "text", text: "reply" }] },
        { type: "user_input", content: [{ type: "text", text: "second turn" }] },
      ],
    });
    assert.ok(hashA);
    assert.equal(hashA, hashB);

    const estimatedIn = estimateInputTokens({
      system_instruction: "system prompt text",
      input: [
        { type: "user_input", content: [{ type: "text", text: "hello world" }] },
        { type: "thought", summary: [{ type: "text", text: "thinking summary" }] },
        { type: "function_call", id: "c1", name: "read", arguments: { path: "/tmp/a" } },
        { type: "function_result", call_id: "c1", name: "read", result: "file contents here" },
      ],
    });
    assert.ok(estimatedIn > 10);

    assert.equal(estimateOutputHoldTokens({ generation_config: { max_output_tokens: 777 } }), 777);
    assert.equal(estimateOutputHoldTokens({ generation_config: { max_output_tokens: 99999 } }), 4096);

    const sseOut = [
      'data: {"event_type":"step.delta","index":0,"delta":{"type":"thought_summary","content":{"type":"text","text":"thinking..."}}}',
      "",
      'data: {"event_type":"step.delta","index":1,"delta":{"type":"text","text":"final answer"}}',
      "",
      'data: {"event_type":"step.delta","index":2,"delta":{"type":"arguments_delta","arguments":"{\\"k\\":\\"v\\"}"}}',
      "",
    ].join("\n");
    assert.ok(estimateOutputTokens(sseOut, "text/event-stream") > 0);

    const jsonOut = JSON.stringify({
      id: "int_2",
      status: "completed",
      steps: [
        { type: "thought", summary: [{ type: "text", text: "reasoned" }] },
        { type: "model_output", content: [{ type: "text", text: "response body" }] },
      ],
    });
    assert.ok(estimateOutputTokens(jsonOut, "application/json") > 0);
  });

  it("recognizes google-interactions endpoint type and derives it only when implemented", () => {
    assert.deepEqual(deriveDefaultEndpointTypes(undefined), []);
    assert.deepEqual(
      deriveDefaultEndpointTypes(interactionsProvider("google-ai-ultra", async () => ({ status: 200, headers: {}, body: null }))),
      ["google-interactions"],
    );
    assert.deepEqual(parseAdvertisedEndpointTypes(["google-interactions", "openai"]), [
      "openai",
      "google-interactions",
    ]);
    assert.deepEqual(parseRequiredEndpointTypes(["google-interactions"]), ["google-interactions"]);
  });
});

function interactionsProvider(
  id: string,
  handler: (body: unknown) => HttpExchange | Promise<HttpExchange>,
): ProviderHandler {
  return {
    id,
    async interactions(request) {
      return handler(request.body);
    },
  };
}

function publish(store: AdminStore, providerId: string, modelId: string): void {
  const connection = store.createConnection(providerId);
  store.putCredentials(connection.id, { accessToken: "tok" }, providerId);
  store.setActive(connection.id, true);
  store.replaceConnectionModels(connection.id, [{ id: modelId }]);
}

async function openGateway(
  closers: Array<() => Promise<void>>,
  options: {
    providers: ProviderHandler[];
    userMaxInflight?: number;
    modelPrices?: { ready: boolean; lookup(modelId: string): { inputNanoPerMillion: number; outputNanoPerMillion: number } | null };
  },
): Promise<{ app: App; store: AdminStore; secret: string; adminCookie: string }> {
  const dir = await mkdtemp(join(tmpdir(), "viate-interactions-"));
  const store = await AdminStore.open(dir);
  const pluginManager: PluginOperator = {
    list: async () =>
      options.providers.map((provider) => ({
        name: `@viateai/plugin-${provider.id}`,
        version: "0.0.0",
        source: "test",
        id: provider.id,
        entry: "dist/index.js",
        status: "active" as const,
        installedAt: new Date().toISOString(),
      })),
    add: async () => {
      throw new Error("not used");
    },
    update: async () => {
      throw new Error("not used");
    },
    remove: async () => {
      throw new Error("not used");
    },
  };
  const app = await buildApp({
    logger: false,
    store,
    providers: options.providers,
    pluginManager,
    modelPrices: options.modelPrices ?? zeroModelPrices,
    userMaxInflight: options.userMaxInflight,
  });
  closers.push(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  seedTestAdmin(store);
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: ORIGIN, host: HOST },
    payload: { email: testAdminAccount.email, password: testAdminAccount.password },
  });
  assert.equal(login.statusCode, 200);
  const setCookie = login.headers["set-cookie"];
  const rawCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(rawCookie);
  const adminCookie = rawCookie.split(";")[0]!;
  const issued = issueClient(store, "client");
  return { app, store, secret: issued.secret, adminCookie };
}

async function waitForInteractionsLog(store: AdminStore, status: number) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const rows = store.listRequestLogs({ endpoint: "interactions", limit: 10 });
    const hit = rows.find((row) => row.status === status);
    if (hit) {
      return hit;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for interactions request log with status ${status}`);
}
