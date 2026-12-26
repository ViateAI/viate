import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import type { ModelPriceLookup } from "./chat.js";
import { AdminStore, type RequestLogRecord } from "./store.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

const prices: ModelPriceLookup = {
  ready: true,
  lookup(modelId: string) {
    if (modelId === "demo" || modelId === "alpha" || modelId === "beta") {
      return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 1_000_000_000 };
    }
    return null;
  },
};

describe("portal playground", () => {
  it("rejects a missing session, a missing csrf token, and a cross-origin post", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-play-auth-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "play-auth@example.com", name: "Auth", password: "password1" });
    store.grantUsd(user.id, "1.00");
    const channel = store.createChannel({ name: "Play", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const key = store.createApiKey("cli", user.id, channel.id);
    publish(store, ["demo"]);
    const app = await buildApp({ logger: false, providers: [chatProvider(() => ({}))], store, modelPrices: prices });
    try {
      const models = await app.inject({ method: "GET", url: `/api/portal/playground/models?keyId=${key.apiKey.id}` });
      assert.equal(models.statusCode, 401);
      const chat = await app.inject({
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        headers: originHeaders(),
        payload: { keyId: key.apiKey.id, model: "demo", messages: [] },
      });
      assert.equal(chat.statusCode, 401);

      const session = await loginPortal(app, "play-auth@example.com", "password1");
      const noCsrf = await portal(app, session, {
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        payload: { keyId: key.apiKey.id, model: "demo", messages: [] },
        csrf: false,
      });
      assert.equal(noCsrf.statusCode, 403);
      assert.equal(noCsrf.json().error.message, "invalid csrf token");

      const foreignOrigin = await app.inject({
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        headers: {
          host: HOST,
          origin: "https://evil.example",
          cookie: session.cookie,
          "x-viate-csrf": session.csrf,
        },
        payload: { keyId: key.apiKey.id, model: "demo", messages: [] },
      });
      assert.equal(foreignOrigin.statusCode, 403);
      assert.equal(foreignOrigin.json().error.message, "invalid origin");
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not call upstream, bill, or log another user's key", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-play-foreign-"));
    const store = await AdminStore.open(dataDir);
    const owner = store.createUser({ email: "owner@example.com", name: "Owner", password: "password1" });
    const other = store.createUser({ email: "other@example.com", name: "Other", password: "password1" });
    store.grantUsd(owner.id, "1.00");
    store.grantUsd(other.id, "1.00");
    const channel = store.createChannel({ name: "Play", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(owner.id, [channel.id]);
    store.setUserChannels(other.id, [channel.id]);
    const owned = store.createApiKey("owned", owner.id, channel.id);
    publish(store, ["demo"]);
    let calls = 0;
    const app = await buildApp({
      logger: false,
      providers: [chatProvider(() => {
        calls += 1;
      })],
      store,
      modelPrices: prices,
    });
    try {
      const session = await loginPortal(app, "other@example.com", "password1");
      const response = await portal(app, session, {
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        payload: {
          keyId: owned.apiKey.id,
          model: "demo",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        },
      });
      assert.equal(response.statusCode, 404);
      assert.equal(response.json().error.message, "api key not found");
      const listed = await portal(app, session, {
        method: "GET",
        url: `/api/portal/playground/models?keyId=${owned.apiKey.id}`,
      });
      assert.equal(listed.statusCode, 404);
      await settleQuiet();
      assert.equal(calls, 0);
      assert.equal(store.listRequestLogs().length, 0);
      assert.equal(store.listLedger(owner.id).some((entry) => entry.reason === "usage"), false);
      assert.equal(store.listLedger(other.id).some((entry) => entry.reason === "usage"), false);
      assert.equal(store.getUser(owner.id)?.balanceUsd, "1.00");
      assert.equal(store.getUser(other.id)?.balanceUsd, "1.00");
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("bills and logs the selected key, forces a non-streaming body, and still rejects a portal cookie on /v1", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-play-bill-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "bill@example.com", name: "Bill", password: "password1" });
    store.grantUsd(user.id, "1.00");
    const channel = store.createChannel({ name: "Play", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const key = store.createApiKey("bill", user.id, channel.id);
    publish(store, ["demo"]);
    const seen: unknown[] = [];
    const app = await buildApp({
      logger: false,
      providers: [chatProvider((body) => {
        seen.push(body);
      })],
      store,
      modelPrices: prices,
    });
    try {
      const session = await loginPortal(app, "bill@example.com", "password1");
      const cookieOnly = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { ...originHeaders(), cookie: session.cookie },
        payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(cookieOnly.statusCode, 401);
      assert.equal(cookieOnly.json().error.message, "invalid api key");
      assert.equal(seen.length, 0);

      const response = await portal(app, session, {
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        payload: {
          keyId: key.apiKey.id,
          model: "demo",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
          temperature: 0,
        },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().choices[0].message.content, "pong");
      assert.deepEqual(seen, [{ model: "demo", messages: [{ role: "user", content: "hi" }], stream: false }]);
      const logged = await waitForLog(store, (row) => row.userId === user.id && row.status === 200);
      assert.equal(logged.apiKeyId, key.apiKey.id);
      assert.equal(logged.apiKeyPrefix, key.apiKey.prefix);
      assert.equal(logged.stream, false);
      assert.equal(logged.inputTokens, 4);
      assert.equal(logged.outputTokens, 2);
      await waitForBalance(store, user.id, "0.999994");
      const usage = store.listLedger(user.id).filter((entry) => entry.reason === "usage");
      assert.equal(usage.length, 1);
      assert.equal(usage[0]?.deltaUsd, "-0.000006");
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("lists models per key channel and rejects a model outside that channel the same way /v1 does", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-play-channel-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "channel@example.com", name: "Channel", password: "password1" });
    store.grantUsd(user.id, "1.00");
    const alpha = store.createChannel({ name: "Alpha", ratio: "1", rule: { kind: "models", bindings: [{ providerId: "openai-compatible", modelId: "alpha" }] } });
    const beta = store.createChannel({ name: "Beta", ratio: "1", rule: { kind: "models", bindings: [{ providerId: "openai-compatible", modelId: "beta" }] } });
    store.setUserChannels(user.id, [alpha.id, beta.id]);
    const keyAlpha = store.createApiKey("alpha", user.id, alpha.id);
    const keyBeta = store.createApiKey("beta", user.id, beta.id);
    publish(store, ["alpha", "beta"]);
    let calls = 0;
    const app = await buildApp({
      logger: false,
      providers: [chatProvider(() => {
        calls += 1;
      })],
      store,
      modelPrices: prices,
    });
    try {
      const session = await loginPortal(app, "channel@example.com", "password1");
      const listedAlpha = await portal(app, session, {
        method: "GET",
        url: `/api/portal/playground/models?keyId=${keyAlpha.apiKey.id}`,
      });
      const listedBeta = await portal(app, session, {
        method: "GET",
        url: `/api/portal/playground/models?keyId=${keyBeta.apiKey.id}`,
      });
      assert.equal(listedAlpha.statusCode, 200);
      assert.equal(listedBeta.statusCode, 200);
      assert.deepEqual(listedAlpha.json().data.map((model: { id: string }) => model.id), ["alpha"]);
      assert.deepEqual(listedBeta.json().data.map((model: { id: string }) => model.id), ["beta"]);

      const viaPlayground = await portal(app, session, {
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        payload: { keyId: keyBeta.apiKey.id, model: "alpha", messages: [{ role: "user", content: "hi" }] },
      });
      const viaV1 = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${keyBeta.secret}` },
        payload: { model: "alpha", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(viaPlayground.statusCode, 403);
      assert.equal(viaPlayground.statusCode, viaV1.statusCode);
      assert.equal(viaPlayground.json().error.message, "model not available");
      assert.equal(viaPlayground.json().error.message, viaV1.json().error.message);
      assert.equal(calls, 0);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects an empty balance the same way /v1 does and does not charge", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-play-balance-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "broke@example.com", name: "Broke", password: "password1" });
    store.grantUsd(user.id, "0.000000001");
    const channel = store.createChannel({ name: "Play", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const key = store.createApiKey("broke", user.id, channel.id);
    publish(store, ["demo"]);
    let calls = 0;
    const app = await buildApp({
      logger: false,
      providers: [chatProvider(() => {
        calls += 1;
      })],
      store,
      modelPrices: prices,
    });
    try {
      const session = await loginPortal(app, "broke@example.com", "password1");
      const viaPlayground = await portal(app, session, {
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        payload: { keyId: key.apiKey.id, model: "demo", messages: [{ role: "user", content: "hi" }] },
      });
      const viaV1 = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${key.secret}` },
        payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(viaPlayground.statusCode, 402);
      assert.equal(viaPlayground.statusCode, viaV1.statusCode);
      assert.equal(viaPlayground.json().error.message, "insufficient balance");
      assert.equal(viaPlayground.json().error.message, viaV1.json().error.message);
      assert.equal(calls, 0);
      assert.equal(store.getUser(user.id)?.balanceUsd, "0.000000001");
      assert.equal(store.listLedger(user.id).some((entry) => entry.reason === "usage"), false);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

type Session = { cookie: string; csrf: string };

async function loginPortal(app: App, email: string, password: string): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: originHeaders(),
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200);
  const cookies = response.headers["set-cookie"];
  const list = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
  return {
    cookie: list.map((part) => String(part).split(";")[0]).join("; "),
    csrf: response.json().csrf as string,
  };
}

function portal(
  app: App,
  session: Session,
  options: { method: "GET" | "POST"; url: string; payload?: Record<string, unknown>; csrf?: boolean },
) {
  return app.inject({
    method: options.method,
    url: options.url,
    headers: {
      ...originHeaders(),
      cookie: session.cookie,
      ...(options.method === "GET" || options.csrf === false ? {} : { "x-viate-csrf": session.csrf }),
    },
    payload: options.payload,
  });
}

function publish(store: AdminStore, modelIds: string[]): void {
  const created = store.createConnection("openai-compatible");
  store.putCredentials(created.id, { token: "k" }, "primary");
  store.setActive(created.id, true);
  store.replaceConnectionModels(created.id, modelIds.map((id) => ({ id })));
}

function chatProvider(onBody: (body: unknown) => void): ProviderHandler {
  return {
    id: "openai-compatible",
    async chatCompletions(request) {
      onBody(request.body);
      const payload = JSON.stringify({
        id: "chatcmpl-play",
        choices: [{ message: { role: "assistant", content: "pong" } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      });
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          },
        }),
      };
    },
  };
}

async function settleQuiet(): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

async function waitForLog(store: AdminStore, ready: (row: RequestLogRecord) => boolean): Promise<RequestLogRecord> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const row = store.listRequestLogs().find(ready);
    if (row) {
      return row;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  const row = store.listRequestLogs().find(ready);
  assert.ok(row);
  return row;
}

async function waitForBalance(store: AdminStore, userId: string, balanceUsd: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (store.getUser(userId)?.balanceUsd === balanceUsd) {
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  assert.equal(store.getUser(userId)?.balanceUsd, balanceUsd);
}
