import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore } from "./store.js";
import { issueClient, zeroModelPrices } from "./test-support.js";
import type { PluginOperator } from "./admin.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type SeenCall = { providerId: string; capability: string; model: unknown };

describe("model alias routing", () => {
  const closers: Array<() => Promise<void>> = [];

  after(async () => {
    resetRoutingStateForTests();
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("forwards an alias to the target model and leaves the response model alone", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers);
    const rawAlias = "  gemini-3.8-flash  ";
    publish(store, "openai-compatible", "gpt-6.2-luna");
    store.upsertModelAlias("  gemini-3.8-flash  ", " gpt-6.2-luna ");
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: rawAlias, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().model, "upstream-kept");
    assert.deepEqual(seen, [{ providerId: "openai-compatible", capability: "chat", model: "gpt-6.2-luna" }]);
    assert.equal(store.getLkgp("gpt-6.2-luna")?.providerId, "openai-compatible");
    assert.equal(store.getLkgp("gemini-3.8-flash"), null);
    const models = await app.inject({ method: "GET", url: "/v1/models", headers: bearer(secret) });
    assert.equal(models.statusCode, 200);
    assert.deepEqual(
      models.json().data.map((model: { id: string }) => model.id),
      ["gpt-6.2-luna"],
    );
    const logged = await waitForLog(store, 200);
    assert.equal(logged.requestModel, rawAlias);
    assert.equal(logged.upstreamModel, "gpt-6.2-luna");
    const detail = store.getRequestLog(logged.id);
    assert.equal(detail?.attempts[0]?.upstreamModel, "gpt-6.2-luna");
  });

  it("keeps unmatched models on the existing route", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers);
    publish(store, "openai-compatible", "gpt-6.2-luna");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    const direct = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "  gpt-6.2-luna  ", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(direct.statusCode, 200);
    assert.equal(seen.at(-1)?.model, "gpt-6.2-luna");
    const missed = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "  Gemini-3.8-flash  ", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(missed.statusCode, 404);
    assert.equal(missed.json().error.message, "unknown model: Gemini-3.8-flash");
    assert.equal(seen.length, 1);
    assert.equal((await waitForLog(store, 200)).requestModel, "gpt-6.2-luna");
    assert.equal((await waitForLog(store, 404)).requestModel, "Gemini-3.8-flash");
  });

  it("pins an alias target to one provider", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers, ["alpha", "beta"]);
    publish(store, "alpha", "gpt-6.2-luna");
    publish(store, "beta", "gpt-6.2-luna");
    store.upsertModelAlias("gemini-3.8-flash", "alpha/gpt-6.2-luna");
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(seen, [{ providerId: "alpha", capability: "chat", model: "gpt-6.2-luna" }]);
    assert.equal(store.getLkgp("alpha/gpt-6.2-luna")?.providerId, "alpha");
  });

  it("prefers the alias over a published model of the same name until the alias is deleted", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers);
    publish(store, "openai-compatible", "gemini-3.8-flash");
    publish(store, "openai-compatible", "gpt-6.2-luna");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    const aliased = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(aliased.statusCode, 200);
    assert.equal(seen.at(-1)?.model, "gpt-6.2-luna");
    store.deleteModelAlias("gemini-3.8-flash");
    const restored = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(seen.at(-1)?.model, "gemini-3.8-flash");
  });

  it("allows an alias only when the channel lists the target", async () => {
    const seen: SeenCall[] = [];
    const { app, store } = await openGateway(seen, closers);
    publish(store, "openai-compatible", "gpt-6.2-luna");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    const allowed = channelKey(store, ["gpt-6.2-luna"]);
    const blocked = channelKey(store, ["gemini-3.8-flash"]);
    const yes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(allowed),
      payload: { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(yes.statusCode, 200);
    const rawAlias = "  gemini-3.8-flash\t";
    const no = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(blocked),
      payload: { model: rawAlias, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(no.statusCode, 403);
    assert.equal(no.json().error.message, "model not available");
    assert.equal(seen.length, 1);
    assert.equal((await waitForLog(store, 403)).requestModel, rawAlias);
  });

  it("bills the target price and rejects a target that has no price", async () => {
    const seen: SeenCall[] = [];
    const prices = {
      ready: true,
      lookup(modelId: string) {
        if (modelId === "gpt-6.2-luna") {
          return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 1_000_000_000 };
        }
        if (modelId === "gemini-3.8-flash") {
          return { inputNanoPerMillion: 2_000_000_000, outputNanoPerMillion: 2_000_000_000 };
        }
        return null;
      },
    };
    const { app, store, secret } = await openGateway(seen, closers, ["openai-compatible"], prices);
    publish(store, "openai-compatible", "gpt-6.2-luna");
    publish(store, "openai-compatible", "gemini-3.8-flash");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    const userId = store.listApiKeys()[0]?.userId;
    assert.ok(userId);
    const billed = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(billed.statusCode, 200);
    await waitForBalance(store, userId, "99.999998");
    store.upsertModelAlias("gemini-3.8-flash", "unpriced-target");
    const missing = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.message, "model price unavailable");
    assert.deepEqual(seen.map((call) => call.model), ["gpt-6.2-luna"]);
  });

  it("reports the alias when the target is not published", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers);
    const rawAlias = "\tgemini-3.8-flash  ";
    publish(store, "openai-compatible", "gemini-3.8-flash");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model: rawAlias, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.message, "unknown model: gemini-3.8-flash");
    assert.equal(seen.length, 0);
    const logged = await waitForLog(store, 404);
    assert.equal(logged.requestModel, rawAlias);
    assert.equal(logged.upstreamModel, null);
  });

  it("forwards an embeddings alias", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers);
    publish(store, "openai-compatible", "gpt-6.2-luna");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    const response = await app.inject({
      method: "POST",
      url: "/v1/embeddings",
      headers: bearer(secret),
      payload: { model: "gemini-3.8-flash", input: "hi" },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().model, "upstream-kept");
    assert.deepEqual(seen, [{ providerId: "openai-compatible", capability: "embeddings", model: "gpt-6.2-luna" }]);
  });

  it("answers alias and direct requests over HTTP on a real listening port", async () => {
    const seen: SeenCall[] = [];
    const { app, store, secret } = await openGateway(seen, closers);
    publish(store, "openai-compatible", "gpt-6.2-luna");
    publish(store, "openai-compatible", "direct-model");
    store.upsertModelAlias("gemini-3.8-flash", "gpt-6.2-luna");
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const request = (model: string) => fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });
    const response = await request("gemini-3.8-flash");
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { model?: string };
    assert.equal(payload.model, "upstream-kept");
    assert.equal(seen[0]?.model, "gpt-6.2-luna");
    const direct = await request("direct-model");
    assert.equal(direct.status, 200);
    await direct.arrayBuffer();
    assert.equal(seen[1]?.model, "direct-model");
  });
});

describe("model alias admin API", () => {
  it("rejects a disabled admin and a missing csrf token", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-alias-admin-"));
    const store = await AdminStore.open(dataDir);
    const disabled = await buildApp({
      logger: false,
      store,
      pluginManager: plugins(),
      adminEnabled: false,
      providers: [],
    });
    const closed = await buildApp({
      logger: false,
      store,
      pluginManager: plugins(),
      adminPassword: "correct-horse",
      adminEnabled: true,
      providers: [],
    });
    try {
      const blocked = await disabled.inject({ method: "GET", url: "/api/admin/model-aliases" });
      assert.equal(blocked.statusCode, 503);
      const session = await login(closed);
      const noCsrf = await closed.inject({
        method: "PUT",
        url: aliasUrl("gemini-3.8-flash"),
        headers: { ...originHeaders(), cookie: session.cookie },
        payload: { target: "gpt-6.2-luna" },
      });
      assert.equal(noCsrf.statusCode, 403);
    } finally {
      await disabled.close();
      await closed.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("creates, replaces, and deletes an alias, and rejects chains", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-alias-crud-"));
    const store = await AdminStore.open(dataDir);
    const app = await buildApp({
      logger: false,
      store,
      pluginManager: plugins(),
      adminPassword: "correct-horse",
      adminEnabled: true,
      providers: [],
    });
    try {
      const session = await login(app);
      const created = await authed(app, session, {
        method: "PUT",
        url: aliasUrl("gemini-3.8-flash"),
        payload: { target: "  gpt-6.2-luna  " },
      });
      assert.equal(created.statusCode, 200);
      assert.equal(created.json().alias.alias, "gemini-3.8-flash");
      assert.equal(created.json().alias.target, "gpt-6.2-luna");
      const createdAt = created.json().alias.createdAt as string;
      const replaced = await authed(app, session, {
        method: "PUT",
        url: aliasUrl("gemini-3.8-flash"),
        payload: { target: "gpt-6.2-luna-2" },
      });
      assert.equal(replaced.statusCode, 200);
      assert.equal(replaced.json().alias.createdAt, createdAt);
      assert.equal(replaced.json().alias.target, "gpt-6.2-luna-2");
      const pinned = await authed(app, session, {
        method: "PUT",
        url: aliasUrl("alpha/gemini"),
        payload: { target: "beta/luna" },
      });
      assert.equal(pinned.statusCode, 200);
      assert.equal(pinned.json().alias.alias, "alpha/gemini");
      const listed = await authed(app, session, { method: "GET", url: "/api/admin/model-aliases" });
      assert.deepEqual(
        listed.json().aliases.map((row: { alias: string }) => row.alias),
        ["alpha/gemini", "gemini-3.8-flash"],
      );
      for (const [name, payload, message] of [
        ["same", { target: "same" }, "alias cannot equal target"],
        ["next", { target: "gemini-3.8-flash" }, "target is an alias"],
        ["gpt-6.2-luna-2", { target: "other" }, "alias is already a target"],
        ["blank", { target: "   " }, "target is required"],
        ["  ", { target: "gpt-6.2-luna" }, "alias is required"],
      ] as const) {
        const url = aliasUrl(name);
        const rejected = await authed(app, session, { method: "PUT", url, payload });
        assert.equal(rejected.statusCode, 400, url);
        assert.equal(rejected.json().error.message, message);
      }
      const missing = await authed(app, session, {
        method: "DELETE",
        url: aliasUrl("missing"),
      });
      assert.equal(missing.statusCode, 404);
      const removed = await authed(app, session, {
        method: "DELETE",
        url: aliasUrl("gemini-3.8-flash"),
      });
      assert.equal(removed.statusCode, 200);
      assert.equal(store.listModelAliases().some((row) => row.alias === "gemini-3.8-flash"), false);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps special-character aliases distinct through admin CRUD and proxy routing", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-alias-identity-"));
    const store = await AdminStore.open(dataDir);
    const seen: SeenCall[] = [];
    const app = await buildApp({
      logger: false,
      store,
      pluginManager: plugins(),
      adminPassword: "correct-horse",
      adminEnabled: true,
      providers: [handler("alpha", seen)],
      modelPrices: zeroModelPrices,
    });
    t.after(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    for (const model of ["gpt-6.2-luna", "other-model", "edited-model"]) publish(store, "alpha", model);
    const secret = issueClient(store, "alias-identity").secret;
    const session = await login(app);
    const examples = [
      ["alpha/gemini", "alpha%2Fgemini"],
      [".", "%2e"],
      ["..", "%2e%2e"],
      ["100%", "100%25"],
      ["模型 + ?#&=", "模型   ?#&="],
    ] as const;
    const save = async (alias: string, target: string) => {
      const response = await authed(app, session, { method: "PUT", url: aliasUrl(alias), payload: { target } });
      assert.equal(response.statusCode, 200, `${alias}: ${response.body}`);
      assert.equal(response.json().alias.alias, alias);
    };
    const request = (model: string) => app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(secret),
      payload: { model, messages: [{ role: "user", content: "hi" }] },
    });
    const expectRoute = async (alias: string, target: string) => {
      const response = await request(alias);
      assert.equal(response.statusCode, 200, `${alias}: ${response.body}`);
      assert.equal(seen.at(-1)?.model, target, alias);
    };

    for (const [first, second] of examples) {
      await save(first, "gpt-6.2-luna");
      await save(second, "other-model");
    }
    for (const [first, second] of examples) {
      await expectRoute(first, "gpt-6.2-luna");
      await expectRoute(second, "other-model");
      await save(second, "edited-model");
      await expectRoute(first, "gpt-6.2-luna");
      await expectRoute(second, "edited-model");
      const removed = await authed(app, session, { method: "DELETE", url: aliasUrl(second) });
      assert.equal(removed.statusCode, 200, second);
      const noLongerAliased = await request(second);
      assert.equal(noLongerAliased.statusCode, 404, second);
      assert.equal(noLongerAliased.json().error.message, `unknown model: ${second}`);
      await expectRoute(first, "gpt-6.2-luna");
    }
    const listed = await authed(app, session, { method: "GET", url: "/api/admin/model-aliases" });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(
      Object.fromEntries(listed.json().aliases.map(({ alias, target }: { alias: string; target: string }) => [alias, target])),
      Object.fromEntries(examples.map(([first]) => [first, "gpt-6.2-luna"])),
    );
    await expectRoute("other-model", "other-model");
  });
});

function publish(store: AdminStore, providerId: string, modelId: string): void {
  const created = store.createConnection(providerId);
  store.putCredentials(created.id, { token: "t" }, "primary");
  store.setActive(created.id, true);
  store.replaceConnectionModels(created.id, [{ id: modelId }]);
}

function channelKey(store: AdminStore, modelIds: string[]): string {
  const user = store.createUser({
    email: `${modelIds.join("-")}@example.com`,
    name: modelIds.join("-"),
    password: "password1",
  });
  store.grantUsd(user.id, "10");
  const channel = store.createChannel({
    name: modelIds.join("-"),
    ratio: "1",
    rule: { kind: "models", modelIds },
  });
  store.setUserChannels(user.id, [channel.id]);
  return store.createApiKey(modelIds.join("-"), user.id, channel.id).secret;
}

async function openGateway(
  seen: SeenCall[],
  closers: Array<() => Promise<void>>,
  providerIds: string[] = ["openai-compatible"],
  modelPrices: { ready: boolean; lookup: (modelId: string) => { inputNanoPerMillion: number; outputNanoPerMillion: number } | null } = zeroModelPrices,
) {
  resetRoutingStateForTests();
  const dataDir = await mkdtemp(join(tmpdir(), "viate-alias-"));
  const store = await AdminStore.open(dataDir);
  const secret = issueClient(store, "alias").secret;
  const app = await buildApp({
    logger: false,
    providers: providerIds.map((id) => handler(id, seen)),
    store,
    modelPrices,
  });
  closers.push(async () => {
    await app.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { app, store, secret };
}

function handler(id: string, seen: SeenCall[]): ProviderHandler {
  const respond = (capability: string) => async (request: { body?: unknown }) => {
    const body = request.body;
    const model = body && typeof body === "object" && "model" in body ? body.model : undefined;
    seen.push({ providerId: id, capability, model });
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: jsonBody({
        id: "ok",
        model: "upstream-kept",
        choices: [{ message: { content: "ok" } }],
      }),
    };
  };
  return {
    id,
    chatCompletions: respond("chat"),
    embeddings: respond("embeddings"),
  };
}

function jsonBody(payload: unknown): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
      controller.close();
    },
  });
}

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}

async function waitForLog(store: AdminStore, status: number) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const row = store.listRequestLogs({}).find((entry) => entry.status === status);
    if (row) {
      return row;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`no request log with status ${status}`);
}

async function waitForBalance(store: AdminStore, userId: string, balanceUsd: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (store.getUser(userId)?.balanceUsd === balanceUsd) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(store.getUser(userId)?.balanceUsd, balanceUsd);
}

function plugins(): PluginOperator {
  return {
    async list() {
      return [];
    },
    async add() {
      return [];
    },
    async update() {
      return [];
    },
    async remove() {
      return [];
    },
  };
}

type Session = { cookie: string; csrf: string };

async function login(app: App): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/login",
    headers: originHeaders(),
    payload: { password: "correct-horse" },
  });
  assert.equal(response.statusCode, 200);
  const setCookie = response.headers["set-cookie"];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return {
    cookie: cookies.map((part) => String(part).split(";")[0]).join("; "),
    csrf: response.json().csrf as string,
  };
}

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

function aliasUrl(alias: string): string {
  return `/api/admin/model-aliases?${new URLSearchParams({ alias })}`;
}

async function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "PUT" | "DELETE"; url: string; payload?: Record<string, unknown> },
) {
  return app.inject({
    method: options.method,
    url: options.url,
    headers: {
      ...originHeaders(),
      cookie: session.cookie,
      ...(options.method === "GET" ? {} : { "x-viate-csrf": session.csrf }),
    },
    payload: options.payload,
  });
}

