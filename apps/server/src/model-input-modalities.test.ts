import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { modelList, type ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore, type PublicModel } from "./store.js";
import { issueClient, seedTestAdmin, testAdminAccount, zeroModelPrices } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type Session = { cookie: string; csrf: string };

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) {
    return undefined;
  }
  return typeof error.statusCode === "number" ? error.statusCode : undefined;
}

function publish(store: AdminStore, providerId: string, models: Array<Parameters<AdminStore["replaceConnectionModels"]>[1][number]>) {
  const connection = store.createConnection(providerId);
  store.putCredentials(connection.id, { token: "t" }, providerId);
  store.setActive(connection.id, true);
  store.replaceConnectionModels(connection.id, models);
  return connection;
}

function publicModel(store: AdminStore, id: string): PublicModel | undefined {
  return store.listPublicCatalog().data.find((model) => model.id === id);
}

describe("model input modalities storage", () => {
  it("defaults to text, preserves plugin declarations, and keeps admin overrides across sync", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-input-modalities-store-"));
    const store = await AdminStore.open(dataDir);
    try {
      const connection = publish(store, "alpha", [
        { id: "vision", input_modalities: ["image", "text", "image", "audio"] },
        { id: "plain" },
      ]);
      assert.deepEqual(publicModel(store, "vision")?.input_modalities, ["text", "image"]);
      assert.deepEqual(publicModel(store, "plain")?.input_modalities, ["text"]);
      assert.deepEqual(
        store.getConnectionModels(connection.id).models.map((model) => ({ id: model.id, inputModalities: model.inputModalities })),
        [
          { id: "plain", inputModalities: undefined },
          { id: "vision", inputModalities: ["text", "image"] },
        ],
      );

      const added = store.addConnectionModel(connection.id, {
        id: "custom-vision",
        name: "Custom Vision",
        endpointTypes: ["openai"],
        inputModalities: ["image", "text"],
      });
      assert.deepEqual(added.models.find((model) => model.id === "custom-vision")?.inputModalities, ["text", "image"]);
      assert.throws(
        () => store.addConnectionModel(connection.id, { id: "bad-empty", endpointTypes: ["openai"], inputModalities: [] }),
        (error: unknown) => statusOf(error) === 400 && error instanceof Error && /inputModalities is required/.test(error.message),
      );
      assert.throws(
        () => store.addConnectionModel(connection.id, { id: "bad-value", endpointTypes: ["openai"], inputModalities: ["audio"] }),
        (error: unknown) => statusOf(error) === 400 && error instanceof Error && /unsupported input modality: audio/.test(error.message),
      );
      assert.deepEqual(publicModel(store, "custom-vision")?.input_modalities, ["text", "image"]);

      store.setModelInputModalities("vision", ["text"]);
      assert.deepEqual(publicModel(store, "vision")?.input_modalities, ["text"]);
      assert.throws(
        () => store.setModelInputModalities("missing", ["text"]),
        (error: unknown) => statusOf(error) === 404 && error instanceof Error && /model is not published/.test(error.message),
      );
      assert.throws(
        () => store.setModelInputModalities("vision", ["audio"]),
        (error: unknown) => statusOf(error) === 400,
      );
      assert.throws(
        () => store.setModelInputModalities("vision", []),
        (error: unknown) => statusOf(error) === 400,
      );

      const before = store.listAdminPublishedModels().find((model) => model.publicId === "vision");
      assert.deepEqual(before?.inputModalities, ["text"]);
      assert.equal(before?.inputModalitiesOverridden, true);
      const plainBefore = store.listAdminPublishedModels().find((model) => model.publicId === "plain");
      assert.deepEqual(plainBefore?.inputModalities, ["text"]);
      assert.equal(plainBefore?.inputModalitiesOverridden, false);

      store.replaceConnectionModels(connection.id, [
        { id: "vision", input_modalities: ["text", "image"] },
        { id: "plain", input_modalities: ["image"] },
      ]);
      assert.deepEqual(publicModel(store, "vision")?.input_modalities, ["text"]);
      assert.deepEqual(publicModel(store, "plain")?.input_modalities, ["image"]);
      assert.deepEqual(
        store.getConnectionModels(connection.id).models.find((model) => model.id === "custom-vision")?.inputModalities,
        ["text", "image"],
      );

      store.clearModelInputModalities("vision");
      assert.deepEqual(publicModel(store, "vision")?.input_modalities, ["text", "image"]);
      assert.equal(store.listAdminPublishedModels().find((model) => model.publicId === "vision")?.inputModalitiesOverridden, false);
      assert.deepEqual(store.clearModelInputModalities("missing"), store.listAdminPublishedModels());
      assert.deepEqual(publicModel(store, "plain")?.input_modalities, ["image"]);
      store.clearModelInputModalities("plain");
      assert.deepEqual(publicModel(store, "plain")?.input_modalities, ["image"]);
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("aggregates declared member capabilities by intersection and falls back to text", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-input-modalities-members-"));
    const store = await AdminStore.open(dataDir);
    try {
      publish(store, "alpha", [{ id: "conflict", input_modalities: ["text", "image"] }, { id: "one-declared" }, { id: "both-empty" }]);
      publish(store, "beta", [{ id: "conflict", input_modalities: ["text"] }, { id: "one-declared", input_modalities: ["text", "image"] }, { id: "both-empty" }, { id: "single-image", input_modalities: ["image"] }]);

      assert.deepEqual(publicModel(store, "conflict")?.input_modalities, ["text"]);
      assert.deepEqual(publicModel(store, "one-declared")?.input_modalities, ["text", "image"]);
      assert.deepEqual(publicModel(store, "both-empty")?.input_modalities, ["text"]);
      assert.deepEqual(publicModel(store, "single-image")?.input_modalities, ["image"]);
      store.setModelInputModalities("conflict", ["text", "image"]);
      assert.deepEqual(publicModel(store, "conflict")?.input_modalities, ["text", "image"]);
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("aliases inherit the target model's input modalities for bare and provider-pinned targets", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-input-modalities-alias-"));
    const store = await AdminStore.open(dataDir);
    try {
      publish(store, "alpha", [
        { id: "deepseek-v4.1-flash", input_modalities: ["text", "image"] },
        { id: "deepseek-v4.1-flash-1214" },
      ]);
      publish(store, "beta", [{ id: "pinned-vision", input_modalities: ["text", "image"] }]);
      store.upsertModelAlias("flash-alias", "deepseek-v4.1-flash");
      store.upsertModelAlias("old-alias", "deepseek-v4.1-flash-1214");
      store.upsertModelAlias("pinned-alias", "beta/pinned-vision");

      assert.deepEqual(publicModel(store, "deepseek-v4.1-flash")?.input_modalities, ["text", "image"]);
      assert.deepEqual(publicModel(store, "deepseek-v4.1-flash-1214")?.input_modalities, ["text"]);
      assert.deepEqual(publicModel(store, "flash-alias")?.input_modalities, ["text", "image"]);
      assert.deepEqual(publicModel(store, "old-alias")?.input_modalities, ["text"]);
      assert.deepEqual(publicModel(store, "pinned-alias")?.input_modalities, ["text", "image"]);
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("migrates older databases with the input_modalities column and override table", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-input-modalities-migrate-"));
    const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
    db.exec(`
      CREATE TABLE connections (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        credentials_enc TEXT,
        display_label TEXT,
        active INTEGER NOT NULL DEFAULT 0,
        keepalive_status TEXT NOT NULL DEFAULT 'idle',
        keepalive_error TEXT,
        keepalive_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO connections (id, provider_id, created_at, updated_at)
      VALUES ('c1', 'openai-compatible', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      CREATE TABLE connection_models (
        connection_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        synced_at TEXT NOT NULL,
        context_length INTEGER,
        custom INTEGER NOT NULL DEFAULT 0,
        endpoint_types TEXT,
        PRIMARY KEY (connection_id, model_id)
      );
      INSERT INTO connection_models (connection_id, model_id, name, enabled, synced_at, custom)
      VALUES ('c1', 'legacy', 'legacy', 1, '2026-01-01T00:00:00.000Z', 1);
    `);
    db.close();
    const store = await AdminStore.open(dataDir);
    try {
      const columns = new DatabaseSync(join(dataDir, "viate.sqlite"));
      const names = (columns.prepare("PRAGMA table_info(connection_models)").all() as Array<{ name: string }>).map((column) => column.name);
      const tables = (columns.prepare("PRAGMA table_info(model_input_modalities)").all() as Array<{ name: string }>).map((column) => column.name);
      columns.close();
      assert.equal(names.includes("input_modalities"), true);
      assert.deepEqual(tables, ["model_id", "input_modalities", "updated_at"]);
      store.putCredentials("c1", { token: "t" }, "legacy");
      store.setActive("c1", true);
      assert.equal("inputModalities" in (store.getConnectionModels("c1").models[0] ?? {}), false);
      assert.deepEqual(store.listPublicCatalog().data[0]?.input_modalities, ["text"]);
      store.setModelInputModalities("legacy", ["text", "image"]);
      assert.deepEqual(store.listPublicCatalog().data[0]?.input_modalities, ["text", "image"]);
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("model input modalities HTTP surface", () => {
  it("exposes capabilities on /v1/models, admin overrides, custom models, and portal views", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-input-modalities-http-"));
    const store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    const plugins: PluginOperator = {
      async list() { return []; },
      async add() { return []; },
      async update() { return []; },
      async remove() { return []; },
    };
    const provider: ProviderHandler = {
      id: "openai-compatible",
      async listModels() {
        return modelList([
          { id: "deepseek-v4.1-flash", input_modalities: ["image", "text"] },
          { id: "deepseek-v4.1-flash-1214" },
        ]);
      },
      async chatCompletions() {
        return { status: 200, headers: { "content-type": "application/json" }, body: null };
      },
    };
    const app = await buildApp({ logger: false, store, providers: [provider], pluginManager: plugins, modelPrices: zeroModelPrices });
    try {
      const connection = store.createConnection("openai-compatible");
      store.putCredentials(connection.id, { token: "t" }, "primary");
      store.setActive(connection.id, true);
      const secret = issueClient(store, "models-client").secret;

      const session = await login(app, testAdminAccount.email, testAdminAccount.password);
      const synced = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/models/sync`,
      });
      assert.equal(synced.statusCode, 200);
      const syncedModels = synced.json().models as Array<{ id: string; inputModalities?: string[] }>;
      assert.deepEqual(syncedModels.find((model) => model.id === "deepseek-v4.1-flash")?.inputModalities, ["text", "image"]);
      assert.equal("inputModalities" in (syncedModels.find((model) => model.id === "deepseek-v4.1-flash-1214") ?? {}), false);

      const listModels = async () => {
        const response = await app.inject({ method: "GET", url: "/v1/models", headers: bearer(secret) });
        assert.equal(response.statusCode, 200);
        return response.json().data as Array<{ id: string; input_modalities: string[] }>;
      };
      let listed = await listModels();
      assert.deepEqual(
        listed.map((model) => ({ id: model.id, input_modalities: model.input_modalities })),
        [
          { id: "deepseek-v4.1-flash", input_modalities: ["text", "image"] },
          { id: "deepseek-v4.1-flash-1214", input_modalities: ["text"] },
        ],
      );

      const override = await authed(app, session, {
        method: "PUT",
        url: "/api/admin/published-models/deepseek-v4.1-flash/input-modalities",
        payload: { inputModalities: ["image", "text"] },
      });
      assert.equal(override.statusCode, 200);
      const overrideModel = (override.json().models as Array<{ publicId: string; inputModalities: string[]; inputModalitiesOverridden: boolean }>)
        .find((model) => model.publicId === "deepseek-v4.1-flash");
      assert.deepEqual(overrideModel?.inputModalities, ["text", "image"]);
      assert.equal(overrideModel?.inputModalitiesOverridden, true);

      const setTextOnly = await authed(app, session, {
        method: "PUT",
        url: "/api/admin/published-models/deepseek-v4.1-flash/input-modalities",
        payload: { inputModalities: ["text"] },
      });
      assert.equal(setTextOnly.statusCode, 200);
      listed = await listModels();
      assert.deepEqual(listed.find((model) => model.id === "deepseek-v4.1-flash")?.input_modalities, ["text"]);

      const invalid = await authed(app, session, {
        method: "PUT",
        url: "/api/admin/published-models/deepseek-v4.1-flash/input-modalities",
        payload: { inputModalities: ["audio"] },
      });
      assert.equal(invalid.statusCode, 400);
      const empty = await authed(app, session, {
        method: "PUT",
        url: "/api/admin/published-models/deepseek-v4.1-flash/input-modalities",
        payload: { inputModalities: [] },
      });
      assert.equal(empty.statusCode, 400);
      const missing = await authed(app, session, {
        method: "PUT",
        url: "/api/admin/published-models/not-published/input-modalities",
        payload: { inputModalities: ["text"] },
      });
      assert.equal(missing.statusCode, 404);

      const noCsrf = await app.inject({
        method: "PUT",
        url: "/api/admin/published-models/deepseek-v4.1-flash-1214/input-modalities",
        headers: { ...originHeaders(), cookie: session.cookie },
        payload: { inputModalities: ["text", "image"] },
      });
      assert.equal(noCsrf.statusCode, 403);
      const anonymous = await app.inject({
        method: "PUT",
        url: "/api/admin/published-models/deepseek-v4.1-flash-1214/input-modalities",
        headers: originHeaders(),
        payload: { inputModalities: ["text", "image"] },
      });
      assert.equal(anonymous.statusCode, 401);

      const resynced = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/models/sync`,
      });
      assert.equal(resynced.statusCode, 200);
      listed = await listModels();
      assert.deepEqual(listed.find((model) => model.id === "deepseek-v4.1-flash")?.input_modalities, ["text"]);

      const reset = await authed(app, session, {
        method: "DELETE",
        url: "/api/admin/published-models/deepseek-v4.1-flash/input-modalities",
      });
      assert.equal(reset.statusCode, 200);
      const resetModel = (reset.json().models as Array<{ publicId: string; inputModalities: string[]; inputModalitiesOverridden: boolean }>)
        .find((model) => model.publicId === "deepseek-v4.1-flash");
      assert.deepEqual(resetModel?.inputModalities, ["text", "image"]);
      assert.equal(resetModel?.inputModalitiesOverridden, false);
      listed = await listModels();
      assert.deepEqual(listed.find((model) => model.id === "deepseek-v4.1-flash")?.input_modalities, ["text", "image"]);

      const custom = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/models`,
        payload: {
          id: "custom-voice",
          name: "Custom Voice",
          endpointTypes: ["openai"],
          inputModalities: ["text", "image"],
        },
      });
      assert.equal(custom.statusCode, 200);
      const customRow = (custom.json().models as Array<{ id: string; inputModalities?: string[] }>)
        .find((model) => model.id === "custom-voice");
      assert.deepEqual(customRow?.inputModalities, ["text", "image"]);
      const customInvalid = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/models`,
        payload: { id: "custom-bad", endpointTypes: ["openai"], inputModalities: ["audio"] },
      });
      assert.equal(customInvalid.statusCode, 400);

      const published = await authed(app, session, { method: "GET", url: "/api/admin/published-models" });
      assert.equal(published.statusCode, 200);
      const publishedFlash = (published.json().models as Array<{ publicId: string; inputModalities: string[] }>)
        .find((model) => model.publicId === "deepseek-v4.1-flash");
      assert.deepEqual(publishedFlash?.inputModalities, ["text", "image"]);

      store.upsertModelAlias("flash-alias", "deepseek-v4.1-flash");
      store.upsertModelAlias("old-alias", "deepseek-v4.1-flash-1214");
      listed = await listModels();
      assert.deepEqual(listed.find((model) => model.id === "flash-alias")?.input_modalities, ["text", "image"]);
      assert.deepEqual(listed.find((model) => model.id === "old-alias")?.input_modalities, ["text"]);

      const chat = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: bearer(secret),
        payload: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(chat.statusCode, 200);

      const email = "portal-models@example.com";
      const user = store.createUser({ email, name: "Portal Models", password: "password1" });
      store.grantUsd(user.id, "10");
      const channel = store.createChannel({ name: "All", ratio: "1", rule: { kind: "all" } });
      store.setUserChannels(user.id, [channel.id]);
      const key = store.createApiKey("portal", user.id, channel.id);
      const portalSession = await login(app, email, "password1");
      const portalChannels = await app.inject({
        method: "GET",
        url: "/api/portal/channels",
        headers: { ...originHeaders(), cookie: portalSession.cookie },
      });
      assert.equal(portalChannels.statusCode, 200);
      const portalModels = portalChannels.json().channels[0].models as Array<{ id: string; inputModalities: string[] }>;
      assert.deepEqual(portalModels.find((model) => model.id === "deepseek-v4.1-flash")?.inputModalities, ["text", "image"]);
      assert.deepEqual(portalModels.find((model) => model.id === "deepseek-v4.1-flash-1214")?.inputModalities, ["text"]);
      assert.deepEqual(portalModels.find((model) => model.id === "custom-voice")?.inputModalities, ["text", "image"]);
      assert.deepEqual(portalModels.find((model) => model.id === "flash-alias")?.inputModalities, ["text", "image"]);

      const playgroundModels = await app.inject({
        method: "GET",
        url: `/api/portal/playground/models?keyId=${key.apiKey.id}`,
        headers: { ...originHeaders(), cookie: portalSession.cookie },
      });
      assert.equal(playgroundModels.statusCode, 200);
      const playgroundFlash = (playgroundModels.json().data as Array<{ id: string; input_modalities: string[] }>)
        .find((model) => model.id === "deepseek-v4.1-flash");
      assert.deepEqual(playgroundFlash?.input_modalities, ["text", "image"]);
    } finally {
      resetRoutingStateForTests();
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

async function login(app: App, email: string, password: string): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: originHeaders(),
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200);
  const setCookie = response.headers["set-cookie"];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = cookies.map((part) => String(part).split(";")[0]).join("; ");
  return { cookie, csrf: response.json().csrf as string };
}

async function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown> },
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