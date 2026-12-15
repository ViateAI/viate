import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { FastifyBaseLogger } from "fastify";
import type { ProviderHandler } from "@viateai/sdk";
import { createKeepaliveScheduler } from "./keepalive.js";
import { createSubscriptionScheduler } from "./subscription.js";
import { AdminStore } from "./store.js";

/**
 * Schedulers reschedule through real timers, so these wait on the platform
 * clock with short intervals instead of fake time.
 */
describe("plugin reconcile", { timeout: 30_000 }, () => {
  it("stops keepalive for an unloaded provider and resumes it after reinstall", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-reconcile-keepalive-"));
    const store = await AdminStore.open(dataDir);
    try {
      let calls = 0;
      const provider: ProviderHandler = {
        id: "reconcile",
        async keepalive() {
          calls += 1;
          return { status: "ok", nextDueMs: 20 };
        },
      };
      const providers = new Map<string, ProviderHandler>([["reconcile", provider]]);
      const connection = store.createConnection("reconcile");
      store.putCredentials(connection.id, { token: "a" }, "One");
      const scheduler = createKeepaliveScheduler({ store, providers, log: silentLog() });

      await scheduler.start();
      await waitFor(() => calls >= 2);

      providers.delete("reconcile");
      scheduler.reconcile();
      await delay(60);
      const frozen = calls;
      await delay(120);
      assert.equal(calls, frozen);
      assert.equal(store.getConnection(connection.id)?.hasCredentials, true);

      providers.set("reconcile", provider);
      scheduler.reconcile();
      await waitFor(() => calls > frozen);
      scheduler.stop();
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("drops subscription work for an unloaded provider and re-arms it on reinstall", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-reconcile-subscription-"));
    const store = await AdminStore.open(dataDir);
    try {
      let calls = 0;
      const provider: ProviderHandler = {
        id: "reconcile",
        async subscription() {
          calls += 1;
          return { status: "ok", plan: "pro", usages: [], nextDueMs: 20 };
        },
      };
      const providers = new Map<string, ProviderHandler>([["reconcile", provider]]);
      const connection = store.createConnection("reconcile");
      store.putCredentials(connection.id, { token: "a" }, "One");
      store.setActive(connection.id, true);
      const scheduler = createSubscriptionScheduler({ store, providers, log: silentLog(), spacingMs: 0 });

      scheduler.start();
      await waitFor(() => calls >= 1);

      // Unloading the provider must drop the armed timer.
      providers.delete("reconcile");
      scheduler.reconcile();
      store.saveSubscriptionSuccess(connection.id, {
        plan: "pro",
        dueAt: new Date(Date.now() - 1_000).toISOString(),
        usages: [],
      });
      await delay(120);
      assert.equal(calls, 1);

      providers.set("reconcile", provider);
      scheduler.reconcile();
      await waitFor(() => calls >= 2);
      scheduler.stop();
    } finally {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

function silentLog(): FastifyBaseLogger {
  const noop = () => undefined;
  return { info: noop, warn: noop, error: noop, debug: noop, fatal: noop, trace: noop } as unknown as FastifyBaseLogger;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function waitFor(check: () => boolean, deadlineMs = 2_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await delay(10);
  }
  assert.fail("condition was not met before the deadline");
}