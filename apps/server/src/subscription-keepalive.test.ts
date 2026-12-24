import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { FastifyBaseLogger } from "fastify";
import type { KeepaliveResult, ProviderHandler, SubscriptionResult } from "@viateai/sdk";
import type { ListedPlugin } from "@viateai/plugin-manager";
import type { PluginOperator } from "./admin.js";
import { buildApp } from "./app.js";
import { createKeepaliveScheduler } from "./keepalive.js";
import { buildSubscriptionViews, createSubscriptionScheduler, SUBSCRIPTION_BACKOFF_MIN_MS } from "./subscription.js";
import { AdminStore } from "./store.js";
import { issueClient, seedTestAdmin, testAdminAccount, zeroModelPrices } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

function silentLog(): FastifyBaseLogger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  } as unknown as FastifyBaseLogger;
}

class StubPlugins implements PluginOperator {
  async list(): Promise<ListedPlugin[]> {
    return [{
      name: "@viateai/plugin-ultra",
      version: "1.0.0",
      source: "file:ultra",
      id: "ultra",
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

function okUsage(nextDueMs = 30 * 60_000): SubscriptionResult {
  return {
    status: "ok",
    plan: "Ultra",
    nextDueMs,
    usages: [{ type: "gemini", label: "Gemini", unit: "percent", used: 10, limit: 100, remaining: 90 }],
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("keepalive and subscription coordination", () => {
  it("stops subscription polling and projects needs_reauth when keepalive enters needs_reauth", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const dataDir = await mkdtemp(join(tmpdir(), "viate-sub-ka-reauth-"));
    const store = await AdminStore.open(dataDir);
    let subscriptionCalls = 0;
    let keepaliveResult: KeepaliveResult = { status: "needs_reauth", error: "invalid_grant: expired" };
    const warnings: Array<Record<string, unknown>> = [];
    const log = {
      debug() {},
      info() {},
      warn(obj: Record<string, unknown>) {
        warnings.push(obj);
      },
      error() {},
    } as unknown as FastifyBaseLogger;

    const provider: ProviderHandler = {
      id: "ultra",
      async keepalive() {
        return keepaliveResult;
      },
      async subscription() {
        subscriptionCalls += 1;
        return { status: "failed", error: "access token expired; waiting for refresh" };
      },
    };
    const providers = new Map([["ultra", provider]]);
    const conn = store.createConnection("ultra", "account@example.test");
    store.putCredentials(conn.id, { token: "old" }, "account@example.test");
    store.setActive(conn.id, true);
    store.saveSubscriptionSuccess(conn.id, {
      plan: "Ultra",
      dueAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      usages: [{
        type: "gemini",
        position: 0,
        group: null,
        label: "Gemini",
        unit: "percent",
        currency: null,
        used: 20,
        limit: 100,
        remaining: 80,
        resetsAt: null,
        unlimited: false,
        reported: true,
      }],
    });

    const subscriptions = createSubscriptionScheduler({ store, providers, log, spacingMs: 0 });
    const keepalive = createKeepaliveScheduler({
      store,
      providers,
      log,
      onNeedsReauth: (id) => subscriptions.pauseForReauth(id),
    });

    try {
      // Seed a failed subscription backoff timer before keepalive reports needs_reauth.
      await subscriptions.refresh(conn.id);
      assert.equal(subscriptionCalls, 1);
      warnings.length = 0;

      await keepalive.start();
      assert.equal(store.getConnection(conn.id)?.keepaliveStatus, "needs_reauth");

      // Advance well beyond backoff and watchdog windows: subscription must NOT retry.
      t.mock.timers.tick(SUBSCRIPTION_BACKOFF_MIN_MS * 20);
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 1);
      assert.equal(
        warnings.filter((entry) => entry.providerId === "ultra" && "status" in entry && entry.status === "failed").length,
        0,
      );

      // View projects needs_reauth with keepalive error and preserves cached usages.
      const view = buildSubscriptionViews(store, providers).find((item) => item.connectionId === conn.id);
      assert.equal(view?.status, "needs_reauth");
      assert.equal(view?.error, "invalid_grant: expired");
      assert.equal(view?.stale, true);
      assert.equal(view?.usages.length, 1);
      assert.equal(store.listSubscriptionUsages().length, 1);

      // Manual refresh must return projected needs_reauth without calling upstream or overwriting error.
      const manual = await subscriptions.refresh(conn.id);
      assert.equal(manual.status, "needs_reauth");
      assert.equal(manual.error, "invalid_grant: expired");
      assert.equal(subscriptionCalls, 1);
      assert.equal(store.getConnection(conn.id)?.subscriptionError, "access token expired; waiting for refresh");

      // Re-arming via reconcile/start must still skip the needs_reauth connection.
      subscriptions.reconcile();
      t.mock.timers.tick(SUBSCRIPTION_BACKOFF_MIN_MS * 2);
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 1);

      // Re-auth via admin credential write clears keepaliveStatus, keepalive runs immediately to ok, and triggers recovery refresh.
      keepaliveResult = { status: "ok", nextDueMs: 50 * 60_000 };
      store.putCredentials(conn.id, { token: "fresh" }, "account@example.test", undefined, "admin");
      await flushMicrotasks();
      t.mock.timers.tick(10);
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 2);
      assert.equal(store.getConnection(conn.id)?.keepaliveStatus, "ok");
    } finally {
      keepalive.stop();
      subscriptions.stop();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not re-fetch healthy non-due subscription on routine keepalive refresh, but refreshes failed or admin writes", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-sub-ka-source-"));
    const store = await AdminStore.open(dataDir);
    let subscriptionCalls = 0;
    let nextSub: SubscriptionResult = okUsage(30 * 60_000);
    const provider: ProviderHandler = {
      id: "ultra",
      async subscription() {
        subscriptionCalls += 1;
        return nextSub;
      },
    };
    const providers = new Map([["ultra", provider]]);
    const conn = store.createConnection("ultra", "healthy@example.test");
    store.putCredentials(conn.id, { token: "t1" }, "healthy@example.test");
    store.setActive(conn.id, true);

    const subscriptions = createSubscriptionScheduler({ store, providers, log: silentLog(), spacingMs: 0 });
    try {
      // Initial healthy fetch sets dueAt 30 minutes in the future.
      await subscriptions.refresh(conn.id);
      assert.equal(subscriptionCalls, 1);
      assert.equal(store.getConnection(conn.id)?.subscriptionStatus, "ok");

      // Routine keepalive token refresh must NOT trigger an extra subscription fetch.
      store.putCredentials(conn.id, { token: "t2" }, undefined, undefined, "keepalive");
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 1);

      // Admin credential save MUST trigger an immediate refresh even when status is ok and not due.
      store.putCredentials(conn.id, { token: "t3" }, undefined, undefined, "admin");
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 2);

      // If subscription previously failed, a keepalive refresh MUST trigger immediate recovery.
      nextSub = { status: "failed", error: "waiting for refresh" };
      await subscriptions.refresh(conn.id);
      assert.equal(subscriptionCalls, 3);
      assert.equal(store.getConnection(conn.id)?.subscriptionStatus, "failed");

      nextSub = okUsage(30 * 60_000);
      store.putCredentials(conn.id, { token: "t4" }, undefined, undefined, "keepalive");
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 4);
      assert.equal(store.getConnection(conn.id)?.subscriptionStatus, "ok");
    } finally {
      subscriptions.stop();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("refreshes on keepalive write when subscription dueAt has already elapsed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-sub-ka-due-"));
    const store = await AdminStore.open(dataDir);
    let subscriptionCalls = 0;
    const provider: ProviderHandler = {
      id: "ultra",
      async subscription() {
        subscriptionCalls += 1;
        return okUsage(30 * 60_000);
      },
    };
    const providers = new Map([["ultra", provider]]);
    const conn = store.createConnection("ultra", "due@example.test");
    store.putCredentials(conn.id, { token: "t1" }, "due@example.test");
    store.setActive(conn.id, true);
    store.saveSubscriptionSuccess(conn.id, {
      plan: "Ultra",
      dueAt: new Date(Date.now() - 5_000).toISOString(),
      usages: [],
    });

    const subscriptions = createSubscriptionScheduler({ store, providers, log: silentLog(), spacingMs: 0 });
    try {
      store.putCredentials(conn.id, { token: "t2" }, undefined, undefined, "keepalive");
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 1);
    } finally {
      subscriptions.stop();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not overwrite error or schedule backoff when keepalive enters needs_reauth mid-flight", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const dataDir = await mkdtemp(join(tmpdir(), "viate-sub-ka-race-"));
    const store = await AdminStore.open(dataDir);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let subscriptionCalls = 0;
    const provider: ProviderHandler = {
      id: "ultra",
      async subscription() {
        subscriptionCalls += 1;
        entered.resolve();
        await release.promise;
        return { status: "failed", error: "access token expired; waiting for refresh" };
      },
    };
    const providers = new Map([["ultra", provider]]);
    const conn = store.createConnection("ultra", "race@example.test");
    store.putCredentials(conn.id, { token: "t1" }, "race@example.test");
    store.setActive(conn.id, true);
    store.saveSubscriptionFailure(conn.id, "failed", "prior error");

    const subscriptions = createSubscriptionScheduler({ store, providers, log: silentLog(), spacingMs: 0 });
    try {
      const inflight = subscriptions.refresh(conn.id);
      await entered.promise;
      // Keepalive flips to needs_reauth while subscription fetch is in flight.
      store.setKeepalive(conn.id, "needs_reauth", "invalid_grant during inflight");
      subscriptions.pauseForReauth(conn.id);
      release.resolve();
      const view = await inflight;
      assert.equal(view.status, "needs_reauth");
      assert.equal(view.error, "invalid_grant during inflight");
      assert.equal(store.getConnection(conn.id)?.subscriptionError, "prior error");

      t.mock.timers.tick(SUBSCRIPTION_BACKOFF_MIN_MS * 20);
      await flushMicrotasks();
      assert.equal(subscriptionCalls, 1);
    } finally {
      subscriptions.stop();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps keepaliveStatus untouched when only subscription returns needs_reauth, and exposes projected needs_reauth over HTTP", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-sub-ka-http-"));
    const store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    let subCalls = 0;
    let kaStatus: KeepaliveResult["status"] = "ok";
    let subMode: "reauth" | "failed" = "reauth";
    const provider: ProviderHandler = {
      id: "ultra",
      async keepalive() {
        return kaStatus === "needs_reauth"
          ? { status: "needs_reauth", error: "Google token refresh failed 400: invalid_grant" }
          : { status: "ok", nextDueMs: 50 * 60_000 };
      },
      async subscription() {
        subCalls += 1;
        return subMode === "reauth"
          ? { status: "needs_reauth", error: "quota sign in" }
          : { status: "failed", error: "waiting for refresh" };
      },
      async chatCompletions() {
        throw new Error("needs_reauth connection must not be routed");
      },
    };
    const app = await buildApp({
      logger: false,
      pluginManager: new StubPlugins(),
      store,
      providers: [provider],
      modelPrices: zeroModelPrices,
    });
    try {
      const loginResp = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: HOST, origin: ORIGIN },
        payload: testAdminAccount,
      });
      const cookie = String(loginResp.headers["set-cookie"]).split(";")[0] ?? "";
      const csrf = loginResp.json().csrf as string;

      const conn = store.createConnection("ultra", "http@example.test");
      store.putCredentials(conn.id, { token: "t" }, "http@example.test");
      store.setActive(conn.id, true);
      store.setKeepalive(conn.id, "ok");

      // Subscription needs_reauth must NOT affect keepaliveStatus.
      const first = await app.inject({
        method: "POST",
        url: `/api/admin/connections/${conn.id}/subscription/refresh`,
        headers: { host: HOST, origin: ORIGIN, cookie, "x-viate-csrf": csrf },
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().subscription.status, "needs_reauth");
      assert.equal(store.getConnection(conn.id)?.keepaliveStatus, "ok");
      assert.equal(subCalls, 1);

      // Once keepalive enters needs_reauth, GET /subscriptions and POST refresh return needs_reauth without calling upstream.
      store.setKeepalive(conn.id, "needs_reauth", "Google token refresh failed 400: invalid_grant");
      subMode = "failed";
      kaStatus = "needs_reauth";

      const list = await app.inject({
        method: "GET",
        url: "/api/admin/subscriptions",
        headers: { host: HOST, origin: ORIGIN, cookie },
      });
      assert.equal(list.statusCode, 200);
      const item = list.json().subscriptions.find((s: { connectionId: string }) => s.connectionId === conn.id);
      assert.equal(item.status, "needs_reauth");
      assert.equal(item.error, "Google token refresh failed 400: invalid_grant");

      const manual = await app.inject({
        method: "POST",
        url: `/api/admin/connections/${conn.id}/subscription/refresh`,
        headers: { host: HOST, origin: ORIGIN, cookie, "x-viate-csrf": csrf },
      });
      assert.equal(manual.statusCode, 200);
      assert.equal(manual.json().subscription.status, "needs_reauth");
      assert.equal(subCalls, 1);

      // Needs-reauth connection remains excluded from routing.
      store.replaceConnectionModels(conn.id, [{ id: "gemini-test", name: "Gemini Test" }]);
      const key = issueClient(store, "route-check");
      const routed = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${key.secret}` },
        payload: { model: "gemini-test", messages: [{ role: "user", content: "ping" }] },
      });
      assert.equal(routed.statusCode, 404);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
