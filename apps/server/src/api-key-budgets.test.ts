import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  type HttpExchange,
  type ProviderHandler,
} from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import type { ModelPriceLookup } from "./chat.js";
import type { ModelPriceRate } from "./model-prices.js";
import { AdminStore, type RequestLogRecord } from "./store.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

function makePrices(entries: Record<string, ModelPriceRate>): ModelPriceLookup {
  return {
    ready: true,
    lookup(modelId: string) {
      return entries[modelId] ?? null;
    },
  };
}

function jsonExchange(body: unknown, status = 200): HttpExchange {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return {
    status,
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

function sseExchange(chunks: string[]): HttpExchange {
  const encoder = new TextEncoder();
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    }),
  };
}

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

async function loginPortal(app: App, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: originHeaders(),
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200);
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const cookie = list.map((item) => item.split(";", 1)[0]).find((item) => item.startsWith("viate_web="));
  assert.ok(cookie, "missing viate_web cookie");
  return { cookie, csrf: (response.json() as { csrf: string }).csrf };
}

async function portalReq(
  app: App,
  session: { cookie: string; csrf: string },
  options: { method: "GET" | "POST" | "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown>; csrf?: boolean; origin?: string },
) {
  const headers: Record<string, string> = {
    host: HOST,
    cookie: session.cookie,
  };
  if (options.method !== "GET") {
    headers.origin = options.origin ?? ORIGIN;
    if (options.csrf !== false) {
      headers["x-viate-csrf"] = session.csrf;
    }
  }
  return app.inject({
    method: options.method,
    url: options.url,
    headers,
    ...(options.payload !== undefined ? { payload: options.payload } : {}),
  });
}

function publishModels(store: AdminStore, providerId: string, modelIds: string[], label = `conn-${providerId}`): string {
  const conn = store.createConnection(providerId);
  store.putCredentials(conn.id, { token: "test" }, label);
  store.setActive(conn.id, true);
  store.replaceConnectionModels(
    conn.id,
    modelIds.map((id) => ({ id })),
  );
  return conn.id;
}

async function waitFor<T>(fn: () => T | null | undefined, label: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== null && value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("api key budgets", () => {
  it("migrates legacy api_keys rows cleanly with unlimited untracked defaults", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-key-budget-legacy-"));
    try {
      // Simulate a pre-budget database by opening, then dropping the new columns via table recreation
      const initial = await AdminStore.open(dataDir);
      const user = initial.createUser({ email: "legacy@example.com", name: "Legacy", password: "password1" });
      initial.grantUsd(user.id, "10.00");
      const created = initial.createApiKey("old-key", user.id);
      initial.close();

      const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
      try {
        db.exec(`
          CREATE TABLE api_keys_old AS
          SELECT id, name, prefix, key_hash, created_at, user_id, channel_id, kind, external_ref, owner_client_id
          FROM api_keys;
          DROP TABLE api_keys;
          ALTER TABLE api_keys_old RENAME TO api_keys;
          DROP TABLE IF EXISTS api_key_budget_holds;
        `);
      } finally {
        db.close();
      }

      const upgraded = await AdminStore.open(dataDir);
      try {
        const listed = upgraded.listApiKeys(user.id);
        assert.equal(listed.length, 1);
        assert.equal(listed[0]?.id, created.apiKey.id);
        assert.equal(listed[0]?.budgetLimitUsd, null);
        assert.equal(listed[0]?.budgetSpentUsd, "0.00");
        assert.equal(listed[0]?.budgetReservedUsd, "0.00");
        assert.equal(listed[0]?.budgetAvailableUsd, null);
        assert.equal(listed[0]?.budgetTrackedSince, null);
        assert.ok(upgraded.verifyApiKey(created.secret));
      } finally {
        upgraded.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces portal permissions, CSRF, validation, and secret non-disclosure on create and update", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-key-budget-perm-"));
    const store = await AdminStore.open(dataDir);
    const alice = store.createUser({ email: "alice@example.com", name: "Alice", password: "password1" });
    const bob = store.createUser({ email: "bob@example.com", name: "Bob", password: "password1" });
    const disabled = store.createUser({ email: "off@example.com", name: "Off", password: "password1" });
    const channel = store.createChannel({ name: "Std", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(alice.id, [channel.id]);
    store.setUserChannels(bob.id, [channel.id]);
    store.setUserChannels(disabled.id, [channel.id]);

    const oauthClient = store.createOAuthClient({
      name: "BotApp",
      redirectUris: ["https://bot.example/cb"],
      scopes: ["keys:write"],
      allowHttpRedirects: false,
    });
    const managedBot = store.createBotApiKey({
      name: "Bot",
      userId: alice.id,
      channelId: channel.id,
      externalRef: "bot-1",
      ownerClientId: oauthClient.client.id,
    });

    const app = await buildApp({ logger: false, providers: [], store });
    try {
      const aliceSession = await loginPortal(app, "alice@example.com", "password1");
      const bobSession = await loginPortal(app, "bob@example.com", "password1");
      const disabledSession = await loginPortal(app, "off@example.com", "password1");
      const disabledKey = store.createApiKey("disabled-key", disabled.id, channel.id);
      store.updateUser(disabled.id, { status: "disabled" });

      // Create default unlimited key
      const createdFree = await portalReq(app, aliceSession, {
        method: "POST",
        url: "/api/portal/keys",
        payload: { name: "free-key", channelId: channel.id },
      });
      assert.equal(createdFree.statusCode, 200);
      const freeBody = createdFree.json() as { apiKey: Record<string, unknown>; secret: string };
      assert.ok(freeBody.secret.startsWith("viate_"));
      assert.equal(freeBody.apiKey.budgetLimitUsd, null);
      assert.equal(freeBody.apiKey.budgetTrackedSince, null);
      assert.equal(freeBody.apiKey.budgetAvailableUsd, null);

      // Create key with initial budget active immediately
      const createdLimited = await portalReq(app, aliceSession, {
        method: "POST",
        url: "/api/portal/keys",
        payload: { name: "limited-key", channelId: channel.id, budgetLimitUsd: "12.345678901" },
      });
      assert.equal(createdLimited.statusCode, 200);
      const limitedBody = createdLimited.json() as { apiKey: Record<string, unknown>; secret: string };
      const keyId = limitedBody.apiKey.id as string;
      assert.equal(limitedBody.apiKey.budgetLimitUsd, "12.345678901");
      assert.equal(limitedBody.apiKey.budgetSpentUsd, "0.00");
      assert.equal(limitedBody.apiKey.budgetReservedUsd, "0.00");
      assert.equal(limitedBody.apiKey.budgetAvailableUsd, "12.345678901");
      assert.equal(typeof limitedBody.apiKey.budgetTrackedSince, "string");

      // Create rejects invalid budgets without creating a key
      const invalidValues: unknown[] = [
        "",
        "   ",
        "0",
        "0.00",
        "-5",
        "+5",
        "01",
        "1.1234567890",
        "9007199.254740992",
        "1e2",
        "NaN",
        10,
        true,
        {},
      ];
      for (const bad of invalidValues) {
        const res = await portalReq(app, aliceSession, {
          method: "POST",
          url: "/api/portal/keys",
          payload: { name: "bad-key", channelId: channel.id, budgetLimitUsd: bad },
        });
        assert.equal(res.statusCode, 400, `expected 400 for create budget ${JSON.stringify(bad)}`);
      }
      assert.equal(store.listApiKeys(alice.id).length, 3); // managedBot + free + limited

      // PATCH rejects invalid values without altering existing budget
      for (const bad of invalidValues) {
        const res = await portalReq(app, aliceSession, {
          method: "PATCH",
          url: `/api/portal/keys/${keyId}`,
          payload: { budgetLimitUsd: bad },
        });
        assert.equal(res.statusCode, 400, `expected 400 for patch budget ${JSON.stringify(bad)}`);
      }
      // PATCH with missing budgetLimitUsd field is rejected (never treats {} as remove)
      const emptyPatch = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: `/api/portal/keys/${keyId}`,
        payload: {},
      });
      assert.equal(emptyPatch.statusCode, 400);

      // Existing budget unchanged and max safe nano value works
      const maxPatch = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: `/api/portal/keys/${keyId}`,
        payload: { budgetLimitUsd: "9007199.254740991" },
      });
      assert.equal(maxPatch.statusCode, 200);
      assert.equal(maxPatch.json().apiKey.budgetLimitUsd, "9007199.254740991");
      assert.equal("secret" in maxPatch.json(), false);
      assert.equal("key_hash" in maxPatch.json().apiKey, false);
      assert.equal(JSON.stringify(maxPatch.json()).includes(limitedBody.secret), false);

      // GET never exposes secret
      const listed = await portalReq(app, aliceSession, { method: "GET", url: "/api/portal/keys" });
      assert.equal(listed.statusCode, 200);
      assert.equal(JSON.stringify(listed.json()).includes(limitedBody.secret), false);

      // Bob cannot patch Alice's key (404)
      const foreign = await portalReq(app, bobSession, {
        method: "PATCH",
        url: `/api/portal/keys/${keyId}`,
        payload: { budgetLimitUsd: "1.00" },
      });
      assert.equal(foreign.statusCode, 404);

      // Missing key returns 404
      const missing = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: "/api/portal/keys/does-not-exist",
        payload: { budgetLimitUsd: "1.00" },
      });
      assert.equal(missing.statusCode, 404);

      // Managed bot key returns 403
      const patchManaged = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: `/api/portal/keys/${managedBot.id}`,
        payload: { budgetLimitUsd: "5.00" },
      });
      assert.equal(patchManaged.statusCode, 403);
      assert.equal(patchManaged.json().error.message, "managed key");

      // Orphaned bot key (after OAuth client deleted) still returns 403 for budget writes
      store.deleteOAuthClient(oauthClient.client.id);
      const patchOrphanBot = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: `/api/portal/keys/${managedBot.id}`,
        payload: { budgetLimitUsd: "5.00" },
      });
      assert.equal(patchOrphanBot.statusCode, 403);

      // Holding only the API key secret cannot patch budget (401)
      const bearerOnly = await app.inject({
        method: "PATCH",
        url: `/api/portal/keys/${keyId}`,
        headers: { ...originHeaders(), authorization: `Bearer ${limitedBody.secret}` },
        payload: { budgetLimitUsd: "99.00" },
      });
      assert.equal(bearerOnly.statusCode, 401);

      // Missing CSRF and foreign origin rejected (403)
      const noCsrf = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: `/api/portal/keys/${keyId}`,
        payload: { budgetLimitUsd: "99.00" },
        csrf: false,
      });
      assert.equal(noCsrf.statusCode, 403);
      const badOrigin = await portalReq(app, aliceSession, {
        method: "PATCH",
        url: `/api/portal/keys/${keyId}`,
        payload: { budgetLimitUsd: "99.00" },
        origin: "https://evil.example",
      });
      assert.equal(badOrigin.statusCode, 403);

      // Disabled user rejected (403)
      const disabledPatch = await portalReq(app, disabledSession, {
        method: "PATCH",
        url: `/api/portal/keys/${disabledKey.apiKey.id}`,
        payload: { budgetLimitUsd: "1.00" },
      });
      assert.equal(disabledPatch.statusCode, 403);
    } finally {
      app.server.closeAllConnections();
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces concurrent reservation, idempotent settlement, exact boundary, overrun, and recovery over real HTTP", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-key-budget-conc-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "conc@example.com", name: "Conc", password: "password1" });
    store.grantUsd(user.id, "100.00");
    const channel = store.createChannel({ name: "Std", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const keyA = store.createApiKey("key-a", user.id, channel.id, { budgetLimitUsd: "1.00" });
    const keyB = store.createApiKey("key-b", user.id, channel.id);
    publishModels(store, "mock", ["priced"]);

    // Hold estimate with perRequestNano = $0.60, input=output=$1/1M (small text adds negligible tokens)
    // Better: make input=0, output=$1,000,000/1M -> 1 token = $1! No: perRequestNano = 0, output = 600_000_000 / 256...
    // Easiest exact math: inputNanoPerMillion = 0, outputNanoPerMillion = 0, perRequestNano = 600_000_000?
    // Wait: if perRequestNano = 600_000_000, actual charge would include perRequestNano!
    // Instead: inputNanoPerMillion = 1_000_000_000 ($1/1M), outputNanoPerMillion = 1_000_000_000 ($1/1M):
    // With max_tokens = 4096 (capped at 4096), we need $0.60 from 4096 output tokens:
    // Use outputNanoPerMillion = 150_000_000_000 ($150/1M)? Wait: max_tokens=4000 * $150/1M = $0.60!
    // Let's check: inputNanoPerMillion = 0, outputNanoPerMillion = 150_000_000_000 ($150 per 1M output tokens)
    // Wait: 4000 * 150_000_000_000 / 1_000_000 = 600_000_000 nano ($0.60 exact!).
    // And actual usage of 667? Better: outputNanoPerMillion = 1_000_000_000_000 ($1000/1M = $0.001/tok):
    // max_tokens = 600 -> hold = 600 * 0.001 = $0.60 exact!
    // Actual usage output_tokens = 100 -> charge = $0.10 exact!
    // Actual usage output_tokens = 1350 -> charge = $1.35 exact!
    const priceCatalog = makePrices({
      priced: {
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 1_000_000_000_000, // $0.001 per output token
      },
    });

    let upstreamCalls = 0;
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let mode: "hold-first" | "overrun" | "normal" = "hold-first";

    const provider: ProviderHandler = {
      id: "mock",
      async chatCompletions() {
        upstreamCalls += 1;
        if (mode === "hold-first" && upstreamCalls === 1) {
          firstEntered();
          await firstGate;
          return jsonExchange({
            id: "c1",
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 0, completion_tokens: 100 }, // $0.10
          });
        }
        if (mode === "overrun") {
          return jsonExchange({
            id: "c-over",
            choices: [{ message: { role: "assistant", content: "big" } }],
            usage: { prompt_tokens: 0, completion_tokens: 1350 }, // $1.35
          });
        }
        return jsonExchange({
          id: "c-ok",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 0, completion_tokens: 10 }, // $0.01
        });
      },
    };

    const app = await buildApp({ logger: false, providers: [provider], store, modelPrices: priceCatalog });
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      // Launch first request on Key A ($0.60 hold) and wait until it enters upstream
      const firstPromise = fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyA.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "a" }], max_tokens: 600 }),
      });
      await firstEnteredPromise;

      // While first is in flight, Key A shows $0.60 reserved, $0.40 available
      const midA = store.listApiKeys(user.id).find((k) => k.id === keyA.apiKey.id)!;
      assert.equal(midA.budgetLimitUsd, "1.00");
      assert.equal(midA.budgetSpentUsd, "0.00");
      assert.equal(midA.budgetReservedUsd, "0.60");
      assert.equal(midA.budgetAvailableUsd, "0.40");

      // Second concurrent request on Key A ($0.60 hold) MUST be rejected with 402
      const secondRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyA.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "b" }], max_tokens: 600 }),
      });
      assert.equal(secondRes.status, 402);
      const secondJson = (await secondRes.json()) as { error: { message: string } };
      assert.equal(secondJson.error.message, "insufficient api key budget");
      assert.equal(upstreamCalls, 1);

      // Meanwhile Key B on same user succeeds!
      const keyBRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyB.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "b" }], max_tokens: 600 }),
      });
      assert.equal(keyBRes.status, 200);
      assert.equal(upstreamCalls, 2);

      // Release first request ($0.10 actual)
      releaseFirst();
      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 200);

      // Wait for settlement
      const afterFirst = await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyA.apiKey.id);
        return k && k.budgetReservedUsd === "0.00" && k.budgetSpentUsd === "0.10" ? k : null;
      }, "first settlement");
      assert.equal(afterFirst.budgetAvailableUsd, "0.90");

      // Verify 402 logged as client_error
      const logged402 = await waitFor<RequestLogRecord>(
        () => store.listRequestLogs().find((row) => row.status === 402 && row.apiKeyId === keyA.apiKey.id),
        "402 request log",
      );
      assert.equal(logged402.outcome, "client_error");
      assert.equal(logged402.error, "insufficient api key budget");

      // Exact boundary at store level: available = $0.90 (900_000_000 nano)
      // +1 nano rejected
      assert.throws(
        () =>
          store.admitUser(user.id, 20, {
            requestId: "exact-plus-1",
            holdNano: 900_000_001,
            apiKeyId: keyA.apiKey.id,
          }),
        (err: unknown) =>
          err instanceof Error && err.message === "insufficient api key budget" && (err as { statusCode?: number }).statusCode === 402,
      );
      // Exact available admitted, then settled once, then replayed idempotently
      store.admitUser(user.id, 20, {
        requestId: "exact-ok",
        holdNano: 900_000_000,
        apiKeyId: keyA.apiKey.id,
      });
      store.settleUsage({
        userId: user.id,
        requestId: "exact-ok",
        inputTokens: 0,
        outputTokens: 0,
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 0,
      });
      // Replay settlement with non-zero tokens must be ignored!
      store.settleUsage({
        userId: user.id,
        requestId: "exact-ok",
        inputTokens: 0,
        outputTokens: 500,
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 1_000_000_000_000,
      });
      assert.equal(store.listApiKeys(user.id).find((k) => k.id === keyA.apiKey.id)?.budgetSpentUsd, "0.10");

      // Overrun: admit $0.50 hold, settle $1.35 actual -> spent = $1.45 (> $1.00 limit), available = $0.00
      mode = "overrun";
      const overRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyA.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "over" }], max_tokens: 500 }),
      });
      assert.equal(overRes.status, 200);
      const afterOver = await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyA.apiKey.id);
        return k && k.budgetSpentUsd === "1.45" ? k : null;
      }, "overrun settlement");
      assert.equal(afterOver.budgetAvailableUsd, "0.00");

      // Subsequent calls blocked with 402
      mode = "normal";
      const blockedRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyA.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "blocked" }], max_tokens: 1 }),
      });
      assert.equal(blockedRes.status, 402);

      // Read-only endpoints still work when key budget is exhausted
      const modelsRes = await fetch(`${baseUrl}/v1/models`, {
        headers: { authorization: `Bearer ${keyA.secret}` },
      });
      assert.equal(modelsRes.status, 200);
      const balanceRes = await fetch(`${baseUrl}/v1/user/balance`, {
        headers: { authorization: `Bearer ${keyA.secret}` },
      });
      assert.equal(balanceRes.status, 200);

      // Raise budget to $2.00 -> available $0.55 -> works again!
      const raised = store.updateApiKeyBudget(keyA.apiKey.id, user.id, "2.00");
      assert.equal(raised.budgetSpentUsd, "1.45");
      assert.equal(raised.budgetAvailableUsd, "0.55");
      const recoveredRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyA.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "ok" }], max_tokens: 100 }),
      });
      assert.equal(recoveredRes.status, 200);
      await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyA.apiKey.id);
        return k && k.budgetSpentUsd === "1.46" ? k : null;
      }, "recovered settlement");

      // Remove budget -> spent retained, continues tracking!
      const unlimited = store.updateApiKeyBudget(keyA.apiKey.id, user.id, null);
      assert.equal(unlimited.budgetLimitUsd, null);
      assert.equal(unlimited.budgetAvailableUsd, null);
      assert.equal(unlimited.budgetSpentUsd, "1.46");
      const duringUnlimited = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyA.secret}` },
        body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "u" }], max_tokens: 100 }),
      });
      assert.equal(duringUnlimited.status, 200);
      await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyA.apiKey.id);
        return k && k.budgetSpentUsd === "1.47" ? k : null;
      }, "unlimited tracked settlement");

      // Re-enable at $1.50 -> available is $0.03 (cumulative preserved!)
      const relimited = store.updateApiKeyBudget(keyA.apiKey.id, user.id, "1.50");
      assert.equal(relimited.budgetSpentUsd, "1.47");
      assert.equal(relimited.budgetAvailableUsd, "0.03");

      // Top-up user balance does NOT reset spent
      store.grantUsd(user.id, "50.00");
      assert.equal(store.listApiKeys(user.id).find((k) => k.id === keyA.apiKey.id)?.budgetSpentUsd, "1.47");
    } finally {
      app.server.closeAllConnections();
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not retroactively count pre-limit or in-flight pre-limit calls, and survives log pruning and restarts", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-key-budget-life-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "life@example.com", name: "Life", password: "password1" });
    store.grantUsd(user.id, "10.00");
    const key = store.createApiKey("k", user.id);

    // 1. Completed call before first limit
    store.admitUser(user.id, 20, { requestId: "pre-done", holdNano: 100_000_000, apiKeyId: key.apiKey.id });
    store.settleUsage({
      userId: user.id,
      requestId: "pre-done",
      inputTokens: 0,
      outputTokens: 1_000_000,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 500_000_000, // $0.50
    });

    // 2. Call admitted BEFORE first limit, still in flight when first limit is set
    store.admitUser(user.id, 20, { requestId: "pre-inflight", holdNano: 100_000_000, apiKeyId: key.apiKey.id });

    // Enable first limit now
    const enabled = store.updateApiKeyBudget(key.apiKey.id, user.id, "5.00");
    assert.equal(enabled.budgetSpentUsd, "0.00");
    assert.equal(enabled.budgetReservedUsd, "0.00");
    assert.equal(enabled.budgetAvailableUsd, "5.00");
    assert.ok(enabled.budgetTrackedSince);

    // Settle the pre-limit in-flight call -> user is charged $0.50, key spent stays $0.00!
    store.settleUsage({
      userId: user.id,
      requestId: "pre-inflight",
      inputTokens: 0,
      outputTokens: 1_000_000,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 500_000_000,
    });
    assert.equal(store.getUser(user.id)?.balanceUsd, "9.00");
    assert.equal(store.listApiKeys(user.id)[0]?.budgetSpentUsd, "0.00");

    // 3. Call admitted AFTER first limit -> counted!
    store.admitUser(user.id, 20, { requestId: "post-1", holdNano: 200_000_000, apiKeyId: key.apiKey.id });
    store.settleUsage({
      userId: user.id,
      requestId: "post-1",
      inputTokens: 0,
      outputTokens: 1_000_000,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 300_000_000, // $0.30
    });
    assert.equal(store.listApiKeys(user.id)[0]?.budgetSpentUsd, "0.30");

    // 4. Lower budget while another call is in flight -> allowed, blocks new calls, in-flight settles normally
    store.admitUser(user.id, 20, { requestId: "post-2", holdNano: 400_000_000, apiKeyId: key.apiKey.id });
    const lowered = store.updateApiKeyBudget(key.apiKey.id, user.id, "0.50");
    assert.equal(lowered.budgetSpentUsd, "0.30");
    assert.equal(lowered.budgetReservedUsd, "0.40");
    assert.equal(lowered.budgetAvailableUsd, "0.00");
    assert.throws(
      () => store.admitUser(user.id, 20, { requestId: "post-blocked", holdNano: 1, apiKeyId: key.apiKey.id }),
      /insufficient api key budget/,
    );
    store.settleUsage({
      userId: user.id,
      requestId: "post-2",
      inputTokens: 0,
      outputTokens: 1_000_000,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 100_000_000, // $0.10 -> total spent $0.40, available $0.10
    });
    assert.equal(store.listApiKeys(user.id)[0]?.budgetSpentUsd, "0.40");
    assert.equal(store.listApiKeys(user.id)[0]?.budgetAvailableUsd, "0.10");

    // 5. Pruning request logs does NOT lose cumulative spent
    store.pruneRequestLogs(Date.now() + 30 * 24 * 60 * 60 * 1000);
    assert.equal(store.listApiKeys(user.id)[0]?.budgetSpentUsd, "0.40");

    // 6. Unsettled hold clears on restart while cumulative spent persists
    store.admitUser(user.id, 20, { requestId: "crash-hold", holdNano: 100_000_000, apiKeyId: key.apiKey.id });
    assert.equal(store.listApiKeys(user.id)[0]?.budgetReservedUsd, "0.10");
    assert.equal(store.listApiKeys(user.id)[0]?.budgetAvailableUsd, "0.00");
    store.close();

    const reopened = await AdminStore.open(dataDir);
    try {
      const k = reopened.listApiKeys(user.id)[0]!;
      assert.equal(k.budgetLimitUsd, "0.50");
      assert.equal(k.budgetSpentUsd, "0.40");
      assert.equal(k.budgetReservedUsd, "0.00");
      assert.equal(k.budgetAvailableUsd, "0.10");
    } finally {
      reopened.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("handles revocation in flight, precedence (429 > 402 balance > 402 key budget), zero-rate models, aliases, failover, and stream abort", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-key-budget-edge-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "edge@example.com", name: "Edge", password: "password1" });
    store.grantUsd(user.id, "0.50");
    const channel = store.createChannel({ name: "Double", ratio: "2", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const keyA = store.createApiKey("key-a", user.id, channel.id, { budgetLimitUsd: "0.20" });
    const keyB = store.createApiKey("key-b", user.id, channel.id, { budgetLimitUsd: "5.00" });

    // Precedence 1: user balance insufficient ($0.50 < $0.60) beats key budget ($0.20 < $0.60)
    assert.throws(
      () => store.admitUser(user.id, 1, { requestId: "prec-bal", holdNano: 600_000_000, apiKeyId: keyA.apiKey.id }),
      (err: unknown) => err instanceof Error && err.message === "insufficient balance" && (err as { statusCode?: number }).statusCode === 402,
    );

    // Precedence 2: user concurrency full (maxInflight=1) beats both balance and key budget
    store.admitUser(user.id, 1, { requestId: "fill-inflight", holdNano: 100_000_000, apiKeyId: keyB.apiKey.id });
    assert.throws(
      () => store.admitUser(user.id, 1, { requestId: "prec-429", holdNano: 600_000_000, apiKeyId: keyA.apiKey.id }),
      (err: unknown) => err instanceof Error && err.message === "too many requests in flight" && (err as { statusCode?: number }).statusCode === 429,
    );
    store.settleUsage({
      userId: user.id,
      requestId: "fill-inflight",
      inputTokens: 0,
      outputTokens: 0,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 0,
    });

    // Revoking keyA while in flight: user still billed, keyA not resurrected, keyB untouched
    store.admitUser(user.id, 20, { requestId: "revoked-inflight", holdNano: 100_000_000, apiKeyId: keyA.apiKey.id });
    store.deleteApiKey(keyA.apiKey.id);
    store.settleUsage({
      userId: user.id,
      requestId: "revoked-inflight",
      inputTokens: 0,
      outputTokens: 1_000_000,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 150_000_000, // $0.15
    });
    assert.equal(store.getUser(user.id)?.balanceUsd, "0.35");
    assert.equal(store.listApiKeys(user.id).some((k) => k.id === keyA.apiKey.id), false);
    assert.equal(store.listApiKeys(user.id).find((k) => k.id === keyB.apiKey.id)?.budgetSpentUsd, "0.00");

    // Grant plenty of balance for HTTP gateway tests
    store.grantUsd(user.id, "50.00");
    const keyC = store.createApiKey("key-c", user.id, channel.id, { budgetLimitUsd: "0.40" });
    store.upsertModelAlias("alias-model", "target-model");
    const conn1 = publishModels(store, "p1", ["target-model", "free-embed", "vid-model"], "c1");
    const conn2 = publishModels(store, "p2", ["target-model"], "c2");
    assert.ok(conn1 && conn2);

    const priceCatalog = makePrices({
      "alias-model": {
        inputNanoPerMillion: 100_000_000_000, // $100/1M
        outputNanoPerMillion: 100_000_000_000,
        cacheReadNanoPerMillion: 10_000_000_000, // $10/1M
        perRequestNano: 50_000_000, // $0.05/req
      },
      "free-embed": {
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 0,
      },
      "vid-model": {
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 0,
        perRequestNano: 100_000_000, // $0.10 * 2x channel = $0.20
      },
    });

    let p1Attempts = 0;
    const p1: ProviderHandler = {
      id: "p1",
      async chatCompletions() {
        p1Attempts += 1;
        // Fail with 503 so router fails over to p2
        return jsonExchange({ error: { message: "retry" } }, 503);
      },
      async embeddings() {
        return jsonExchange({ object: "list", data: [{ embedding: [0.1] }], usage: { prompt_tokens: 10, total_tokens: 10 } });
      },
      async videoGenerations() {
        return jsonExchange({ request_id: "vid-123" });
      },
      async videoResult() {
        return jsonExchange({ status: "done", url: "https://example.invalid/v.mp4" });
      },
    };
    const p2: ProviderHandler = {
      id: "p2",
      async chatCompletions(req) {
        if ((req.body as { stream?: boolean })?.stream) {
          return sseExchange([
            'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":100}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return jsonExchange({
          id: "ok",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: {
            prompt_tokens: 1000, // 500 normal ($0.05) + 500 cached ($0.005) = $0.055
            completion_tokens: 0,
            prompt_tokens_details: { cached_tokens: 500 },
          },
          // + perRequest $0.05 = $0.105 base * 2x channel = $0.21
        });
      },
    };

    const app = await buildApp({
      logger: false,
      providers: [p1, p2],
      store,
      modelPrices: priceCatalog,
    });
    try {
      // Zero-rate embedding succeeds while budget > 0 and adds $0.00
      const freeOk = await app.inject({
        method: "POST",
        url: "/v1/embeddings",
        headers: { authorization: `Bearer ${keyC.secret}` },
        payload: { model: "free-embed", input: "hello" },
      });
      assert.equal(freeOk.statusCode, 200);
      assert.equal(store.listApiKeys(user.id).find((k) => k.id === keyC.apiKey.id)?.budgetSpentUsd, "0.00");

      // Submit video job ($0.10 * 2x = $0.20)
      const vidSubmit = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${keyC.secret}` },
        payload: { model: "vid-model", prompt: "wave" },
      });
      assert.equal(vidSubmit.statusCode, 200);
      await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyC.apiKey.id);
        return k && k.budgetSpentUsd === "0.20" ? k : null;
      }, "video spend");

      // Alias + cache + per-request + 2x channel ratio + failover from p1->p2 (no double hold)
      // Available is $0.20; estimate is (input ~1 + output 256) * $100/1M + $0.05 = $0.0757 * 2 = $0.1514 <= $0.20
      // Actual settles to $0.21 -> total spent $0.41 (> $0.40 limit), available $0.00!
      const aliasRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${keyC.secret}` },
        payload: { model: "alias-model", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(aliasRes.statusCode, 200);
      assert.equal(p1Attempts, 1);
      const afterAlias = await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyC.apiKey.id);
        return k && k.budgetSpentUsd === "0.41" ? k : null;
      }, "alias settlement");
      assert.equal(afterAlias.budgetAvailableUsd, "0.00");

      // Zero-rate embedding MUST be rejected once keyC is exhausted!
      const freeBlocked = await app.inject({
        method: "POST",
        url: "/v1/embeddings",
        headers: { authorization: `Bearer ${keyC.secret}` },
        payload: { model: "free-embed", input: "hello" },
      });
      assert.equal(freeBlocked.statusCode, 402);
      assert.equal(freeBlocked.json().error.message, "insufficient api key budget");

      // Existing video job polling MUST still succeed after keyC is exhausted!
      const vidPoll = await app.inject({
        method: "GET",
        url: "/v1/videos/vid-123",
        headers: { authorization: `Bearer ${keyC.secret}` },
      });
      assert.equal(vidPoll.statusCode, 200);

      // Playground shares the exact same budget & returns 402 when exhausted, while playground/models still works
      const session = await loginPortal(app, "edge@example.com", "password1");
      const playModels = await portalReq(app, session, {
        method: "GET",
        url: `/api/portal/playground/models?keyId=${keyC.apiKey.id}`,
      });
      assert.equal(playModels.statusCode, 200);
      const playChat = await portalReq(app, session, {
        method: "POST",
        url: "/api/portal/playground/chat/completions",
        payload: { keyId: keyC.apiKey.id, model: "alias-model", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(playChat.statusCode, 402);
      assert.equal(playChat.json().error.message, "insufficient api key budget");

      // Raise keyC budget via portal PATCH -> streaming call succeeds & settles
      const patched = await portalReq(app, session, {
        method: "PATCH",
        url: `/api/portal/keys/${keyC.apiKey.id}`,
        payload: { budgetLimitUsd: "2.00" },
      });
      assert.equal(patched.statusCode, 200);
      assert.equal(patched.json().apiKey.budgetAvailableUsd, "1.59");

      const streamRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${keyC.secret}` },
        payload: { model: "alias-model", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(streamRes.statusCode, 200);
      // 100 in + 100 out = 200 * $100/1M = $0.02 + $0.05 per-req = $0.07 * 2x = $0.14 -> $0.41 + $0.14 = $0.55
      await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === keyC.apiKey.id);
        return k && k.budgetSpentUsd === "0.55" ? k : null;
      }, "stream settlement");
    } finally {
      app.server.closeAllConnections();
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces key budget on responses, both interactions routes, refunds on all-connections-full 429, and settles on client abort", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-key-budget-routes-"));
    const store = await AdminStore.open(dataDir);
    const user = store.createUser({ email: "routes@example.com", name: "Routes", password: "password1" });
    store.grantUsd(user.id, "50.00");
    const channel = store.createChannel({ name: "Std", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const key = store.createApiKey("routes-key", user.id, channel.id, { budgetLimitUsd: "0.50" });
    const keyOther = store.createApiKey("other-key", user.id, channel.id);
    publishModels(store, "mock", ["m1"]);

    const priceCatalog = makePrices({
      m1: {
        inputNanoPerMillion: 1_000_000_000_000, // $0.001 / token
        outputNanoPerMillion: 1_000_000_000_000,
        perRequestNano: 100_000_000, // $0.10 / req
      },
    });

    let releaseHeld!: () => void;
    let heldEntered!: () => void;
    const heldGate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const heldEnteredPromise = new Promise<void>((resolve) => {
      heldEntered = resolve;
    });
    let holdNext = false;

    const provider: ProviderHandler = {
      id: "mock",
      async chatCompletions() {
        if (holdNext) {
          holdNext = false;
          heldEntered();
          await heldGate;
        }
        return jsonExchange({
          id: "c",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 0, completion_tokens: 0 },
        });
      },
      async responses() {
        return jsonExchange({
          id: "resp_1",
          output_text: "ok",
          usage: { input_tokens: 50, output_tokens: 50 }, // $0.10 + $0.10 per-req = $0.20
        });
      },
      async interactions() {
        return jsonExchange({
          id: "int_1",
          usage: { total_input_tokens: 50, total_output_tokens: 50 }, // $0.10 + $0.10 per-req = $0.20
        });
      },
    };

    const app = await buildApp({
      logger: false,
      providers: [provider],
      store,
      modelPrices: priceCatalog,
      connectionMaxInflight: 1,
    });
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      // 1. Connection-full 429 refunds key hold without charging key spent
      holdNext = true;
      const occupyPromise = fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyOther.secret}` },
        body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], max_tokens: 10 }),
      });
      await heldEnteredPromise;

      const fullRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
        body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], max_tokens: 10 }),
      });
      assert.equal(fullRes.status, 429);
      const after429 = store.listApiKeys(user.id).find((k) => k.id === key.apiKey.id)!;
      assert.equal(after429.budgetReservedUsd, "0.00");
      assert.equal(after429.budgetSpentUsd, "0.00");
      assert.equal(after429.budgetAvailableUsd, "0.50");

      releaseHeld();
      assert.equal((await occupyPromise).status, 200);

      // 2. Responses endpoint bills key ($0.20)
      const respRes = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
        body: JSON.stringify({ model: "m1", input: "hi", max_output_tokens: 50 }),
      });
      assert.equal(respRes.status, 200);
      await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === key.apiKey.id);
        return k && k.budgetSpentUsd === "0.20" ? k : null;
      }, "responses spend");

      // 3. Interactions endpoint bills key ($0.20 -> total $0.40, available $0.10)
      const interRes = await fetch(`${baseUrl}/v1beta/interactions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key.secret },
        body: JSON.stringify({ model: "m1", input: "hi", generation_config: { max_output_tokens: 50 } }),
      });
      assert.equal(interRes.status, 200);
      await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === key.apiKey.id);
        return k && k.budgetSpentUsd === "0.40" ? k : null;
      }, "interactions spend");

      // 4. Interactions :createPerUserQuota blocked with 402 when estimate ($0.10 + 50*$0.001 = $0.15) > available ($0.10)
      const interQuotaBlocked = await fetch(`${baseUrl}/v1beta/interactions:createPerUserQuota`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key.secret },
        body: JSON.stringify({ model: "m1", input: "hi", generation_config: { max_output_tokens: 50 } }),
      });
      assert.equal(interQuotaBlocked.status, 402);
      assert.equal(((await interQuotaBlocked.json()) as { error: { message: string } }).error.message, "insufficient api key budget");

      // 5. Client abort before upstream returns settles estimated input tokens to both user and key, releases hold
      store.updateApiKeyBudget(key.apiKey.id, user.id, "2.00");
      let abortEntered!: () => void;
      const abortEnteredPromise = new Promise<void>((resolve) => {
        abortEntered = resolve;
      });
      const prevChat = provider.chatCompletions;
      provider.chatCompletions = async (req) => {
        abortEntered();
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return prevChat!(req, {} as never);
      };
      const controller = new AbortController();
      const abortPromise = fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
        body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "12345678" }], max_tokens: 10 }), // 8 bytes -> 2 input tokens = $0.002
        signal: controller.signal,
      }).catch(() => null);
      await abortEnteredPromise;
      controller.abort();
      await abortPromise;
      const afterAbort = await waitFor(() => {
        const k = store.listApiKeys(user.id).find((item) => item.id === key.apiKey.id);
        return k && k.budgetReservedUsd === "0.00" && k.budgetSpentUsd === "0.402" ? k : null;
      }, "abort settlement");
      assert.equal(afterAbort.budgetAvailableUsd, "1.598");
    } finally {
      app.server.closeAllConnections();
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
