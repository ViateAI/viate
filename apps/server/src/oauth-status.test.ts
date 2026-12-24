import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import type { ListedPlugin } from "@viateai/plugin-manager";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
import type { PluginReloadListener, PluginRuntime } from "./plugin-runtime.js";
import { AdminStore } from "./store.js";
import { seedTestAdmin, testAdminAccount } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type Session = { cookie: string; csrf: string };

class StubPlugins implements PluginOperator {
  async list(): Promise<ListedPlugin[]> {
    return [{
      name: "@viateai/plugin-oauth-reauth",
      version: "1.0.0",
      source: "file:oauth-reauth",
      id: "oauth-reauth",
      status: "active",
    }];
  }

  async add(): Promise<ListedPlugin[]> {
    throw new Error("not used");
  }

  async update(): Promise<ListedPlugin[]> {
    throw new Error("not used");
  }

  async remove(): Promise<ListedPlugin[]> {
    throw new Error("not used");
  }
}

function makeProvider(options: {
  onExchange?: (code: string | undefined) => Promise<void> | void;
  failExchange?: () => string | null;
}): ProviderHandler {
  return {
    id: "oauth-reauth",
    async startOAuth({ callbackUrl }) {
      const state = new URL(callbackUrl).searchParams.get("state") ?? "";
      return {
        type: "authorization_url",
        authorizationUrl: `https://auth.example.test/authorize?state=${encodeURIComponent(state)}`,
        session: { secret: "must-stay-server-side", state },
      };
    },
    async exchangeOAuth({ code }) {
      await options.onExchange?.(code);
      const failure = options.failExchange?.();
      if (failure) {
        throw new Error(failure);
      }
      return {
        credentials: { token: `token:${code ?? ""}` },
        displayLabel: "reauthed@example.test",
      };
    },
  };
}

function makeRuntime(provider: ProviderHandler): {
  runtime: PluginRuntime;
  swap: (next: ProviderHandler) => void;
} {
  const providers = new Map<string, ProviderHandler>([[provider.id, provider]]);
  const listeners = new Set<PluginReloadListener>();
  const runtime = {
    providers,
    failures: [],
    generation: "gen-1",
    subscribe(listener: PluginReloadListener) {
      listeners.add(listener);
    },
    async reload() {
      return { generation: "gen-1", plugins: [], failures: [] };
    },
    stop() {},
  } as unknown as PluginRuntime;
  return {
    runtime,
    swap(next: ProviderHandler) {
      providers.set(next.id, next);
      for (const listener of listeners) {
        void listener({ generation: "gen-2", plugins: [], failures: [] });
      }
    },
  };
}

async function login(app: App, password = testAdminAccount.password, email = testAdminAccount.email): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: HOST, origin: ORIGIN },
    payload: { email, password },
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
  options: { method: "GET" | "POST" | "DELETE"; url: string; payload?: string | object | Buffer },
) {
  return app.inject({
    method: options.method,
    url: options.url,
    headers: {
      host: HOST,
      origin: ORIGIN,
      cookie: session.cookie,
      ...(options.method === "GET" ? {} : { "x-viate-csrf": session.csrf }),
    },
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
}

describe("oauth transaction status", () => {
  let dataDir = "";
  let store: AdminStore;
  let app: App;
  let runtimeController: ReturnType<typeof makeRuntime>;
  let failExchange: string | null = null;
  let onExchange: ((code: string | undefined) => Promise<void> | void) | undefined;

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "viate-oauth-status-"));
    store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    runtimeController = makeRuntime(makeProvider({
      onExchange: (code) => onExchange?.(code),
      failExchange: () => failExchange,
    }));
    app = await buildApp({
      logger: false,
      pluginManager: new StubPlugins(),
      pluginRuntime: runtimeController.runtime,
      store,
    });
  });

  after(async () => {
    await app.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("returns state on authorization_url start without leaking session and tracks new connection callback", async () => {
    const session = await login(app);
    const created = store.createConnection("oauth-reauth", "new-account");

    const unauth = await app.inject({
      method: "GET",
      url: `/api/admin/connections/${created.id}/oauth/status?state=abc`,
      headers: { host: HOST, origin: ORIGIN },
    });
    assert.equal(unauth.statusCode, 401);

    const missingState = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${created.id}/oauth/status`,
    });
    assert.equal(missingState.statusCode, 400);

    const missingConn = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/does-not-exist/oauth/status?state=abc`,
    });
    assert.equal(missingConn.statusCode, 404);

    const started = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${created.id}/oauth/start`,
    });
    assert.equal(started.statusCode, 200);
    const body = started.json();
    assert.equal(body.type, "authorization_url");
    assert.equal(body.session, undefined);
    assert.equal(typeof body.state, "string");
    assert.ok(body.state.length > 0);
    assert.equal(new URL(body.authorizationUrl).searchParams.get("state"), body.state);

    const pending = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${created.id}/oauth/status?state=${encodeURIComponent(body.state)}`,
    });
    assert.equal(pending.statusCode, 200);
    assert.deepEqual(pending.json(), { status: "pending" });

    const otherState = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${created.id}/oauth/status?state=other-state`,
    });
    assert.deepEqual(otherState.json(), { status: "none" });

    const callback = await app.inject({
      method: "GET",
      url: `/api/admin/oauth/callback?state=${encodeURIComponent(body.state)}&code=fresh-code`,
    });
    assert.equal(callback.statusCode, 302);

    const complete = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${created.id}/oauth/status?state=${encodeURIComponent(body.state)}`,
    });
    assert.equal(complete.statusCode, 200);
    assert.deepEqual(complete.json(), { status: "complete" });
    assert.deepEqual(store.getCredentials(created.id), { token: "token:fresh-code" });

    const otherConn = store.createConnection("oauth-reauth", "other");
    const wrongConn = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${otherConn.id}/oauth/status?state=${encodeURIComponent(body.state)}`,
    });
    assert.deepEqual(wrongConn.json(), { status: "none" });
  });

  it("stays pending for an existing needs_reauth connection even with old credentials and concurrent keepalive writes", async () => {
    const session = await login(app);
    const existing = store.createConnection("oauth-reauth", "existing@example.test");
    store.putCredentials(existing.id, { token: "old-expired-token" }, "existing@example.test");
    store.setKeepalive(existing.id, "needs_reauth", "invalid_grant");

    const started = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${existing.id}/oauth/start`,
    });
    assert.equal(started.statusCode, 200);
    const state = started.json().state as string;

    // Concurrent keepalive credential write must NOT falsely complete the OAuth flow.
    store.putCredentials(existing.id, { token: "keepalive-write" }, "existing@example.test", undefined, "keepalive");
    store.setDisplayLabel(existing.id, "renamed@example.test");

    const stillPending = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${existing.id}/oauth/status?state=${encodeURIComponent(state)}`,
    });
    assert.deepEqual(stillPending.json(), { status: "pending" });

    // Failed manual exchange must keep status pending.
    failExchange = "upstream rejected code";
    try {
      const failed = await authed(app, session, {
        method: "POST",
        url: `/api/admin/connections/${existing.id}/oauth/exchange`,
        payload: { callback: `http://127.0.0.1:4321/callback?code=bad&state=${encodeURIComponent(state)}` },
      });
      assert.equal(failed.statusCode, 400);
    } finally {
      failExchange = null;
    }

    const pendingAfterFailure = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${existing.id}/oauth/status?state=${encodeURIComponent(state)}`,
    });
    assert.deepEqual(pendingAfterFailure.json(), { status: "pending" });

    // Succeeding manual exchange marks the flow complete and resets keepaliveStatus to idle.
    const exchanged = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${existing.id}/oauth/exchange`,
      payload: { callback: `http://127.0.0.1:4321/callback?code=good&state=${encodeURIComponent(state)}` },
    });
    assert.equal(exchanged.statusCode, 200);
    assert.equal(store.getConnection(existing.id)?.keepaliveStatus, "idle");
    assert.deepEqual(store.getCredentials(existing.id), { token: "token:good" });

    const done = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${existing.id}/oauth/status?state=${encodeURIComponent(state)}`,
    });
    assert.deepEqual(done.json(), { status: "complete" });

    // Starting a new flow invalidates the previous state.
    const restarted = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${existing.id}/oauth/start`,
    });
    const nextState = restarted.json().state as string;
    const oldAfterRestart = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${existing.id}/oauth/status?state=${encodeURIComponent(state)}`,
    });
    assert.deepEqual(oldAfterRestart.json(), { status: "none" });
    const nextPending = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${existing.id}/oauth/status?state=${encodeURIComponent(nextState)}`,
    });
    assert.deepEqual(nextPending.json(), { status: "pending" });
  });

  it("clears pending and completed status on plugin reload, connection delete, and revoked initiator", async () => {
    const session = await login(app);
    const reloaded = store.createConnection("oauth-reauth", "reload-test");
    const started = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${reloaded.id}/oauth/start`,
    });
    const state = started.json().state as string;

    // Plugin hot reload retires pending flow.
    runtimeController.swap(makeProvider({
      onExchange: (code) => onExchange?.(code),
      failExchange: () => failExchange,
    }));
    const afterReload = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${reloaded.id}/oauth/status?state=${encodeURIComponent(state)}`,
    });
    assert.deepEqual(afterReload.json(), { status: "none" });

    // Completed status is also cleared on plugin reload.
    const started2 = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${reloaded.id}/oauth/start`,
    });
    const state2 = started2.json().state as string;
    await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${reloaded.id}/oauth/exchange`,
      payload: { callback: `http://127.0.0.1:4321/callback?code=c2&state=${encodeURIComponent(state2)}` },
    });
    assert.deepEqual(
      (await authed(app, session, {
        method: "GET",
        url: `/api/admin/connections/${reloaded.id}/oauth/status?state=${encodeURIComponent(state2)}`,
      })).json(),
      { status: "complete" },
    );
    runtimeController.swap(makeProvider({
      onExchange: (code) => onExchange?.(code),
      failExchange: () => failExchange,
    }));
    assert.deepEqual(
      (await authed(app, session, {
        method: "GET",
        url: `/api/admin/connections/${reloaded.id}/oauth/status?state=${encodeURIComponent(state2)}`,
      })).json(),
      { status: "none" },
    );

    // Revoked initiator during exchange does not record complete.
    const tempEmail = `revoked-${crypto.randomUUID()}@example.test`;
    const tempUser = store.createUser({ email: tempEmail, password: "fixture-password", name: "Temp Admin" });
    const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
    try {
      db.prepare("INSERT INTO admin_grants (user_id) VALUES (?)").run(tempUser.id);
      const tempSession = await login(app, "fixture-password", tempEmail);
      const started3 = await authed(app, tempSession, {
        method: "POST",
        url: `/api/admin/connections/${reloaded.id}/oauth/start`,
      });
      const state3 = started3.json().state as string;
      onExchange = () => {
        store.updateUser(tempUser.id, { status: "disabled" });
      };
      const rejected = await app.inject({
        method: "GET",
        url: `/api/admin/oauth/callback?state=${encodeURIComponent(state3)}&code=c3`,
      });
      assert.equal(rejected.statusCode, 403);
      assert.deepEqual(
        (await authed(app, session, {
          method: "GET",
          url: `/api/admin/connections/${reloaded.id}/oauth/status?state=${encodeURIComponent(state3)}`,
        })).json(),
        { status: "none" },
      );
    } finally {
      onExchange = undefined;
      db.close();
    }

    // Deleting a connection clears pending/completed entries and returns 404 on status check.
    const started4 = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${reloaded.id}/oauth/start`,
    });
    const state4 = started4.json().state as string;
    const deleted = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${reloaded.id}`,
    });
    assert.equal(deleted.statusCode, 200);
    const afterDelete = await authed(app, session, {
      method: "GET",
      url: `/api/admin/connections/${reloaded.id}/oauth/status?state=${encodeURIComponent(state4)}`,
    });
    assert.equal(afterDelete.statusCode, 404);
  });
});
