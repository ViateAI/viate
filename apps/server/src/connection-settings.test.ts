import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { ListedPlugin } from "@viateai/plugin-manager";
import type { JsonPostRequest, ProviderConnection, ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
import { AdminStore } from "./store.js";
import { issueClient, zeroModelPrices } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type SeenCall = {
  capability: string;
  connectionId: string;
  settings: Record<string, unknown>;
  body: unknown;
};

describe("connection settings store", () => {
  it("keeps settings across credential writes and reads null as unconfigured", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-settings-store-"));
    const store = await AdminStore.open(dataDir);
    try {
      const created = store.createConnection("fixture", "desk");
      assert.equal(created.settings, null);
      store.putCredentials(created.id, { token: "a" }, "desk");
      const saved = store.setConnectionSettings(created.id, { allowFast: false });
      assert.deepEqual(saved.settings, { allowFast: false });

      const rewritten = store.putCredentials(created.id, { token: "b" }, "next");
      assert.deepEqual(rewritten.settings, { allowFast: false });
      assert.deepEqual(store.getCredentials(created.id), { token: "b" });

      store.setActive(created.id, true);
      store.replaceConnectionModels(created.id, [{ id: "demo" }]);
      assert.deepEqual(store.listPublishedMembers()[0]?.settings, { allowFast: false });

      const cleared = store.setConnectionSettings(created.id, null);
      assert.equal(cleared.settings, null);
      assert.deepEqual(store.listPublishedMembers()[0]?.settings, {});

      store.deleteConnection(created.id);
      assert.equal(store.getConnection(created.id), null);
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("migrates an old connections table and serves unconfigured settings as {}", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-settings-migrate-"));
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
    `);
    db.prepare(
      "INSERT INTO connections (id, provider_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run("old", "fixture", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
    db.close();

    const store = await AdminStore.open(dataDir);
    try {
      assert.equal(store.getConnection("old")?.settings, null);
      store.putCredentials("old", { token: "k" }, "old");
      store.setActive("old", true);
      store.replaceConnectionModels("old", [{ id: "demo" }]);
      assert.deepEqual(store.listPublishedMembers({ modelId: "demo" })[0]?.settings, {});
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("connection settings passthrough", () => {
  it("gives each connection its own settings and keeps the original body across failover", async () => {
    const fixture = await openFixture();
    try {
      const blocked = publish(fixture, "blocked");
      const open = publish(fixture, "open");
      fixture.store.setConnectionSettings(blocked.id, { allowFast: false });
      fixture.store.setConnectionSettings(open.id, { allowFast: true, tier: "flex" });
      fixture.fail.add(blocked.id);

      const response = await fixture.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: bearer(fixture.secret),
        payload: { model: "demo", input: "hi", service_tier: "priority" },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(fixture.seen.map((call) => call.connectionId), [blocked.id, open.id]);
      assert.deepEqual(fixture.seen[0]?.settings, { allowFast: false });
      assert.deepEqual(fixture.seen[1]?.settings, { allowFast: true, tier: "flex" });
      assert.equal(bodyTier(fixture.seen[0]?.body), "priority");
      assert.equal(bodyTier(fixture.seen[1]?.body), "priority");
    } finally {
      await fixture.close();
    }
  });

  it("passes {} for an unconfigured connection and the new value on the next request", async () => {
    const fixture = await openFixture();
    try {
      const connection = publish(fixture, "plain");
      const first = await fixture.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: bearer(fixture.secret),
        payload: { model: "demo", input: "hi" },
      });
      assert.equal(first.statusCode, 200);
      assert.deepEqual(fixture.seen.at(-1)?.settings, {});

      fixture.store.setConnectionSettings(connection.id, { allowFast: false });
      const second = await fixture.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: bearer(fixture.secret),
        payload: { model: "demo", input: "hi", service_tier: "priority" },
      });
      assert.equal(second.statusCode, 200);
      assert.deepEqual(fixture.seen.at(-1)?.settings, { allowFast: false });
      assert.equal(fixture.seen.at(-1)?.connectionId, connection.id);
    } finally {
      await fixture.close();
    }
  });

  it("passes settings to listModels and videoResult", async () => {
    const fixture = await openFixture();
    try {
      const connection = publish(fixture, "media");
      fixture.store.setConnectionSettings(connection.id, { allowFast: false, tier: "standard" });
      const session = await login(fixture.app);

      const synced = await authed(fixture.app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/models/sync`,
      });
      assert.equal(synced.statusCode, 200);
      assert.equal(fixture.seen.at(-1)?.capability, "listModels");
      assert.deepEqual(fixture.seen.at(-1)?.settings, { allowFast: false, tier: "standard" });

      const submitted = await fixture.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: bearer(fixture.secret),
        payload: { model: "demo", prompt: "a lighthouse" },
      });
      assert.equal(submitted.statusCode, 200);
      const polled = await fixture.app.inject({
        method: "GET",
        url: "/v1/videos/vid-123",
        headers: bearer(fixture.secret),
      });
      assert.equal(polled.statusCode, 200);
      const video = fixture.seen.find((call) => call.capability === "videoResult");
      assert.equal(video?.connectionId, connection.id);
      assert.deepEqual(video?.settings, { allowFast: false, tier: "standard" });
    } finally {
      await fixture.close();
    }
  });

  it("leaves settings unchanged when OAuth and keepalive rewrite credentials", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-settings-rewrite-"));
    const store = await AdminStore.open(dataDir);
    const connection = store.createConnection("fixture", "oauth");
    store.setConnectionSettings(connection.id, { allowFast: false });
    const seen: SeenCall[] = [];
    const app = await buildApp({
      logger: false,
      store,
      providers: [provider(seen, new Set())],
      pluginManager: fakePlugins(),
      adminPassword: "correct-horse",
      adminEnabled: true,
      modelPrices: zeroModelPrices,
    });
    try {
      const session = await login(app);
      const started = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/oauth/start`,
        payload: {},
      });
      assert.equal(started.statusCode, 200);
      const polled = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${connection.id}/oauth/poll`,
      });
      assert.equal(polled.statusCode, 200);
      assert.equal(polled.json().type, "complete");
      assert.deepEqual(store.getConnection(connection.id)?.settings, { allowFast: false });
      assert.deepEqual(store.getCredentials(connection.id), { token: "oauth" });

      store.putCredentials(connection.id, { refresh: true, token: "before" });
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        const credentials = store.getCredentials(connection.id) as { token?: string };
        if (credentials.token === "refreshed") break;
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(resolve);
        await promise;
      }
      assert.deepEqual(store.getCredentials(connection.id), { token: "refreshed" });
      assert.deepEqual(store.getConnection(connection.id)?.settings, { allowFast: false });
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("PUT /api/admin/connections/:id/settings", () => {
  it("saves, reads, rejects bad values, and requires csrf", async () => {
    const fixture = await openFixture();
    try {
      const connection = fixture.store.createConnection("fixture", "desk");
      fixture.store.putCredentials(connection.id, { token: "k" }, "desk");
      const session = await login(fixture.app);

      const plugins = await authed(fixture.app, session, { method: "GET", url: "/api/admin/plugins" });
      assert.equal(plugins.statusCode, 200);
      assert.deepEqual(plugins.json().plugins[0]?.connectionSettings, [
        {
          key: "allowFast",
          label: "允许 Fast 模式",
          kind: "boolean",
          defaultValue: true,
        },
        {
          key: "tier",
          label: "Tier",
          kind: "select",
          defaultValue: "standard",
          options: [
            { label: "Standard", value: "standard" },
            { label: "Flex", value: "flex" },
          ],
        },
      ]);

      const listed = await authed(fixture.app, session, { method: "GET", url: "/api/admin/connections" });
      assert.equal(listed.json().connections.find((item: { id: string }) => item.id === connection.id)?.settings, null);

      const noCsrf = await fixture.app.inject({
        method: "PUT",
        url: `/api/admin/connections/${connection.id}/settings`,
        headers: { ...originHeaders(), cookie: session.cookie },
        payload: { settings: { allowFast: false } },
      });
      assert.equal(noCsrf.statusCode, 403);

      const saved = await authed(fixture.app, session, {
        method: "PUT",
        url: `/api/admin/connections/${connection.id}/settings`,
        payload: { settings: { allowFast: false, tier: "flex" } },
      });
      assert.equal(saved.statusCode, 200);
      assert.deepEqual(saved.json().connection.settings, { allowFast: false, tier: "flex" });

      const again = await authed(fixture.app, session, { method: "GET", url: "/api/admin/connections" });
      assert.deepEqual(
        again.json().connections.find((item: { id: string }) => item.id === connection.id)?.settings,
        { allowFast: false, tier: "flex" },
      );

      const unknown = await authed(fixture.app, session, {
        method: "PUT",
        url: `/api/admin/connections/${connection.id}/settings`,
        payload: { settings: { other: true } },
      });
      assert.equal(unknown.statusCode, 400);
      assert.equal(unknown.json().error.type, "viate_error");

      const badType = await authed(fixture.app, session, {
        method: "PUT",
        url: `/api/admin/connections/${connection.id}/settings`,
        payload: { settings: { allowFast: "no" } },
      });
      assert.equal(badType.statusCode, 400);

      const badSelect = await authed(fixture.app, session, {
        method: "PUT",
        url: `/api/admin/connections/${connection.id}/settings`,
        payload: { settings: { tier: "priority" } },
      });
      assert.equal(badSelect.statusCode, 400);
      assert.deepEqual(fixture.store.getConnection(connection.id)?.settings, { allowFast: false, tier: "flex" });

      const cleared = await authed(fixture.app, session, {
        method: "PUT",
        url: `/api/admin/connections/${connection.id}/settings`,
        payload: { settings: null },
      });
      assert.equal(cleared.statusCode, 200);
      assert.equal(cleared.json().connection.settings, null);

      const missing = fixture.store.createConnection("not-loaded");
      const unloaded = await authed(fixture.app, session, {
        method: "PUT",
        url: `/api/admin/connections/${missing.id}/settings`,
        payload: { settings: null },
      });
      assert.equal(unloaded.statusCode, 400);
      assert.match(unloaded.json().error.message, /provider not loaded/);
    } finally {
      await fixture.close();
    }
  });
});

type Fixture = {
  app: App;
  store: AdminStore;
  seen: SeenCall[];
  fail: Set<string>;
  secret: string;
  close: () => Promise<void>;
};

async function openFixture(): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "viate-settings-"));
  const store = await AdminStore.open(dataDir);
  const seen: SeenCall[] = [];
  const fail = new Set<string>();
  const app = await buildApp({
    logger: false,
    store,
    providers: [provider(seen, fail)],
    pluginManager: fakePlugins(),
    adminPassword: "correct-horse",
    adminEnabled: true,
    modelPrices: zeroModelPrices,
  });
  const client = issueClient(store, "settings");
  return {
    app,
    store,
    seen,
    fail,
    secret: client.secret,
    close: async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function publish(fixture: Fixture, label: string): { id: string } {
  const connection = fixture.store.createConnection("fixture", label);
  fixture.store.putCredentials(connection.id, { token: label }, label);
  fixture.store.setActive(connection.id, true);
  fixture.store.replaceConnectionModels(connection.id, [{ id: "demo" }]);
  return connection;
}

function provider(seen: SeenCall[], fail: Set<string>): ProviderHandler {
  return {
    id: "fixture",
    connectionSettings: [
      { key: "allowFast", label: "允许 Fast 模式", kind: "boolean", defaultValue: true },
      {
        key: "tier",
        label: "Tier",
        kind: "select",
        defaultValue: "standard",
        options: [
          { label: "Standard", value: "standard" },
          { label: "Flex", value: "flex" },
        ],
      },
    ],
    startOAuth() {
      return Promise.resolve({ type: "paste_code" });
    },
    pollOAuth() {
      return Promise.resolve({ type: "complete", credentials: { token: "oauth" }, displayLabel: "oauth" });
    },
    async keepalive(input) {
      assert.equal("settings" in input, false);
      const credentials = input.credentials as { refresh?: boolean };
      if (!credentials.refresh) {
        return { status: "ok" };
      }
      return { status: "ok", credentials: { token: "refreshed" }, displayLabel: "refreshed" };
    },
    async responses(request, connection) {
      record(seen, "responses", request, connection);
      const body = request.body;
      if (body && typeof body === "object" && !Array.isArray(body) && "service_tier" in body) {
        delete body.service_tier;
      }
      if (fail.has(connection.connectionId)) {
        return { status: 503, headers: {}, body: null };
      }
      return jsonExchange({ ok: true });
    },
    async listModels(_request, connection) {
      seen.push({
        capability: "listModels",
        connectionId: connection.connectionId,
        settings: connection.settings,
        body: null,
      });
      return { object: "list", data: [{ id: "demo", object: "model" }] };
    },
    async videoGenerations(request, connection) {
      record(seen, "videoGenerations", request, connection);
      return jsonExchange({ request_id: "vid-123" });
    },
    async videoResult(request, connection) {
      record(seen, "videoResult", request, connection);
      return jsonExchange({ request_id: "vid-123", status: "completed" });
    },
  };
}

function record(seen: SeenCall[], capability: string, request: JsonPostRequest, connection: ProviderConnection): void {
  seen.push({
    capability,
    connectionId: connection.connectionId,
    settings: connection.settings,
    body: request.body && typeof request.body === "object" ? { ...request.body } : request.body,
  });
}

function bodyTier(body: unknown): unknown {
  return body && typeof body === "object" && "service_tier" in body ? body.service_tier : undefined;
}

function jsonExchange(value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

function fakePlugins(): PluginOperator {
  const listed: ListedPlugin[] = [
    {
      name: "@viate/fixture",
      version: "1.0.0",
      source: "file:fixture",
      id: "fixture",
      status: "active",
    },
  ];
  return {
    async list() {
      return listed;
    },
    async add() {
      return listed;
    },
    async update() {
      return listed;
    },
    async remove() {
      return listed;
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

async function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "POST" | "PUT"; url: string; payload?: Record<string, unknown> },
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

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}
