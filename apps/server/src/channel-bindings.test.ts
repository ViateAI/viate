import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { parseOpenAIChatUsage, type ProviderHandler } from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import type { PluginOperator } from "./admin.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore } from "./store.js";
import { seedTestAdmin, testAdminAccount } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type UpstreamCall = {
  providerId: string;
  connectionId: string;
  model: string;
};

describe("channel provider-model bindings", () => {
  const closers: Array<() => Promise<void>> = [];

  after(async () => {
    resetRoutingStateForTests();
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("isolates same-name models per provider, enforces per-model scope without union, blocks cross-provider pins before pricing/admission, and isolates retries from sticky/LKGP", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-channel-bindings-"));
    const store = await AdminStore.open(dataDir);
    const calls: UpstreamCall[] = [];
    const failProviders = new Set<string>();

    const makeHandler = (id: string): ProviderHandler => ({
      id,
      async chatCompletions(request, connection) {
        const model =
          request.body && typeof request.body === "object" && "model" in request.body
            ? String(request.body.model)
            : "";
        calls.push({ providerId: id, connectionId: connection.connectionId, model });
        if (failProviders.has(id)) {
          return {
            status: 503,
            headers: { "content-type": "application/json" },
            body: textStream(JSON.stringify({ error: "retryable upstream failure" })),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          parseUsage: parseOpenAIChatUsage,
          body: textStream(
            JSON.stringify({
              id: `resp-${id}`,
              model,
              choices: [{ index: 0, message: { role: "assistant", content: `from-${id}` } }],
              usage: { prompt_tokens: 1000, completion_tokens: 0 },
            }),
          ),
        };
      },
    });

    // Alpha has TWO connections; Beta has ONE connection; Gamma has ONE connection.
    const alpha1 = store.createConnection("alpha", "Alpha 1");
    const alpha2 = store.createConnection("alpha", "Alpha 2");
    const beta1 = store.createConnection("beta", "Beta 1");
    const gamma1 = store.createConnection("gamma", "Gamma 1");
    for (const conn of [alpha1, alpha2, beta1, gamma1]) {
      store.putCredentials(conn.id, { token: conn.id }, conn.displayLabel ?? conn.id);
      store.setActive(conn.id, true);
    }

    store.replaceConnectionModels(alpha1.id, [
      { id: "model-m", name: "Alpha M", context_length: 8192, input_modalities: ["text"] },
      { id: "model-n", name: "Alpha N", context_length: 64000, input_modalities: ["text", "image"] },
      { id: "org/real-m", name: "Alpha Slash", context_length: 16000 },
    ]);
    store.replaceConnectionModels(alpha2.id, [
      { id: "model-m", name: "Alpha M", context_length: 8192, input_modalities: ["text"] },
      { id: "model-n", name: "Alpha N", context_length: 64000, input_modalities: ["text", "image"] },
    ]);
    store.replaceConnectionModels(beta1.id, [
      { id: "model-m", name: "Beta M", context_length: 128000, input_modalities: ["text", "image"] },
      { id: "model-n", name: "Beta N", context_length: 32000, input_modalities: ["text"] },
      { id: "org/real-m", name: "Beta Slash", context_length: 32000 },
    ]);
    store.replaceConnectionModels(gamma1.id, [
      { id: "model-m", name: "Gamma M", context_length: 256000, input_modalities: ["text", "image"] },
    ]);

    store.setAdvertisedEndpointTypes("alpha", ["openai"]);
    store.setAdvertisedEndpointTypes("beta", ["openai", "openai-response"]);
    store.setAdvertisedEndpointTypes("gamma", ["openai", "openai-image"]);

    // Set explicit global provider order for model-m: beta first, then alpha, then gamma.
    store.setPublishedModelProviders("model-m", ["beta", "alpha", "gamma"]);

    // Verify admin published-models deduplicates alpha's 2 connections into 1 provider entry.
    const adminPublished = store.listAdminPublishedModels().find((m) => m.publicId === "model-m");
    assert.deepEqual(
      adminPublished?.providers.map((p) => p.providerId),
      ["beta", "alpha", "gamma"],
    );

    const user = store.createUser({ email: "cust@example.com", name: "Cust", password: "password1" });
    store.grantUsd(user.id, "10");

    // Zero-balance user to verify 403 happens BEFORE pricing & admission (not 402/400).
    const brokeUser = store.createUser({ email: "broke@example.com", name: "Broke", password: "password1" });

    const chanAlphaM = store.createChannel({
      name: "Alpha M Only",
      ratio: "1",
      rule: { kind: "models", bindings: [{ providerId: "alpha", modelId: "model-m" }] },
    });
    const chanBetaM = store.createChannel({
      name: "Beta M Only",
      ratio: "1",
      rule: { kind: "models", bindings: [{ providerId: "beta", modelId: "model-m" }] },
    });
    const chanCross = store.createChannel({
      name: "Cross Split",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [
          { providerId: "alpha", modelId: "model-m" },
          { providerId: "beta", modelId: "model-n" },
          { providerId: "alpha", modelId: "org/real-m" },
        ],
      },
    });
    const chanBothM = store.createChannel({
      name: "Alpha+Beta M",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [
          { providerId: "alpha", modelId: "model-m" },
          { providerId: "beta", modelId: "model-m" },
        ],
      },
    });

    store.setUserChannels(user.id, [chanAlphaM.id, chanBetaM.id, chanCross.id, chanBothM.id]);
    store.setUserChannels(brokeUser.id, [chanCross.id]);

    const keyAlphaM = store.createApiKey("k-alpha-m", user.id, chanAlphaM.id);
    const keyBetaM = store.createApiKey("k-beta-m", user.id, chanBetaM.id);
    const keyCross = store.createApiKey("k-cross", user.id, chanCross.id);
    const keyBothM = store.createApiKey("k-both-m", user.id, chanBothM.id);
    const keyBrokeCross = store.createApiKey("k-broke", brokeUser.id, chanCross.id);

    const app = await buildApp({
      logger: false,
      store,
      providers: [makeHandler("alpha"), makeHandler("beta"), makeHandler("gamma"), makeHandler("org")],
      modelPrices: {
        ready: true,
        lookup(modelId) {
          if (modelId === "model-m" || modelId === "model-n" || modelId === "org/real-m" || modelId === "alpha/org/real-m") {
            return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 0 };
          }
          // Notice beta/model-m intentionally has NO price to verify 403 fires before price lookup!
          return null;
        },
      },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    // 1. Two channels bound to alpha vs beta for the same model route strictly to their selected provider.
    const rAlpha = await chat(app, keyAlphaM.secret, "model-m", "hello-alpha");
    assert.equal(rAlpha.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "alpha");

    const rBeta = await chat(app, keyBetaM.secret, "model-m", "sticky-poison-prompt");
    assert.equal(rBeta.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "beta");

    // 2. Poisoned LKGP + sticky message hash from beta MUST NOT leak into Alpha-only channel even when alpha fails with retryable 503!
    calls.length = 0;
    failProviders.add("alpha");
    const rAlphaFail = await chat(app, keyAlphaM.secret, "model-m", "sticky-poison-prompt");
    assert.equal(rAlphaFail.statusCode, 503);
    assert.equal(calls.length, 2); // Both alpha1 and alpha2 tried
    assert.deepEqual(
      [...new Set(calls.map((c) => c.providerId))],
      ["alpha"],
    );
    const failLog = await waitForRequestLog(store, (row) => row.apiKeyId === keyAlphaM.apiKey.id && row.status === 503);
    const failDetail = store.getRequestLog(failLog.id);
    assert.ok(failDetail);
    assert.equal(failDetail.attempts.length, 2);
    assert.equal(failDetail.attempts.every((a) => a.providerId === "alpha"), true);

    // 3. Channel with BOTH alpha + beta: customer sees 1 model, and retryable alpha failure fails over to beta (never gamma)!
    calls.length = 0;
    const bothModels = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyBothM.secret}` },
    });
    assert.equal(bothModels.statusCode, 200);
    const bothData = bothModels.json().data as Array<{
      id: string;
      owned_by: string;
      children?: Array<{ id: string; owned_by: string }>;
      supported_endpoint_types: string[];
      context_length?: number;
      input_modalities: string[];
    }>;
    assert.equal(bothData.length, 1);
    assert.equal(bothData[0]?.id, "model-m");
    assert.equal(bothData[0]?.owned_by, "viate");
    assert.deepEqual(
      bothData[0]?.children?.map((c) => c.id),
      ["beta/model-m", "alpha/model-m"],
    );
    assert.deepEqual(bothData[0]?.supported_endpoint_types, ["openai", "openai-response"]);
    assert.equal(bothData[0]?.context_length, 128000);

    // Force alpha first (including LKGP) so failover from alpha -> beta is exercised!
    store.setPublishedModelProviders("model-m", ["alpha", "beta", "gamma"]);
    store.setLkgp("model-m", "alpha", alpha1.id);
    const rFailover = await chat(app, keyBothM.secret, "model-m", "failover-test");
    assert.equal(rFailover.statusCode, 200);
    assert.deepEqual(
      calls.map((c) => c.providerId),
      ["alpha", "alpha", "beta"],
    );
    failProviders.delete("alpha");

    // 4. Cross-split channel: (alpha, model-m) + (beta, model-n). No channel-wide union!
    calls.length = 0;
    const balanceBefore = store.getUser(user.id)?.balanceUsd;
    const crossPinBetaM = await chat(app, keyCross.secret, "beta/model-m", "no-cross");
    assert.equal(crossPinBetaM.statusCode, 403);
    assert.equal(crossPinBetaM.json().error.message, "provider not available");
    const crossPinAlphaN = await chat(app, keyCross.secret, "alpha/model-n", "no-cross");
    assert.equal(crossPinAlphaN.statusCode, 403);
    assert.equal(crossPinAlphaN.json().error.message, "provider not available");
    const brokePinBetaM = await chat(app, keyBrokeCross.secret, "beta/model-m", "no-cross-broke");
    assert.equal(brokePinBetaM.statusCode, 403); // 403 BEFORE 400 missing price and BEFORE 402 insufficient balance!
    assert.equal(calls.length, 0);
    assert.equal(store.getUser(user.id)?.balanceUsd, balanceBefore);

    // Literal slash model ("org/real-m" when "org" is also a loaded provider)
    const slashOk = await chat(app, keyCross.secret, "org/real-m", "slash");
    assert.equal(slashOk.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "alpha");
    assert.equal(calls.at(-1)?.model, "org/real-m");

    const slashPinAlpha = await chat(app, keyCross.secret, "alpha/org/real-m", "slash-pin-ok");
    assert.equal(slashPinAlpha.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "alpha");

    const slashPinBeta = await chat(app, keyCross.secret, "beta/org/real-m", "slash-pin-denied");
    assert.equal(slashPinBeta.statusCode, 403);
    assert.equal(slashPinBeta.json().error.message, "provider not available");

    // 5. Scoped catalog capabilities do not leak unauthorized provider capabilities & DO NOT prune global provider rank!
    store.setPublishedModelProviders("model-m", ["beta", "alpha", "gamma"]);
    const alphaCatalogRes = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyAlphaM.secret}` },
    });
    assert.equal(alphaCatalogRes.statusCode, 200);
    const alphaModel = alphaCatalogRes.json().data[0];
    assert.equal(alphaModel.id, "model-m");
    assert.equal(alphaModel.owned_by, "alpha");
    assert.equal(alphaModel.children, undefined);
    assert.equal(alphaModel.context_length, 8192);
    assert.deepEqual(alphaModel.supported_endpoint_types, ["openai"]);
    assert.deepEqual(alphaModel.input_modalities, ["text"]);

    // Verify explicit input_modalities override is preserved even when scoped to alpha
    store.setModelInputModalities("model-m", ["text", "image"]);
    const alphaOverridden = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyAlphaM.secret}` },
    });
    assert.deepEqual(alphaOverridden.json().data[0].input_modalities, ["text", "image"]);
    store.clearModelInputModalities("model-m");

    // Verify global provider order is UNCHANGED after reading alpha-only channel catalog!
    assert.deepEqual(
      store.listPublicCatalog().data.find((m) => m.id === "model-m")?.children?.map((c) => c.id),
      ["beta/model-m", "alpha/model-m", "gamma/model-m"],
    );

    // Verify portal /api/portal/channels & /api/portal/playground/models reflect scoped capabilities
    const portalCookie = await loginCookie(app, "cust@example.com", "password1");
    const portalChannels = await app.inject({
      method: "GET",
      url: "/api/portal/channels",
      headers: { origin: ORIGIN, host: HOST, cookie: portalCookie },
    });
    assert.equal(portalChannels.statusCode, 200);
    const portalAlpha = portalChannels.json().channels.find((c: { id: string }) => c.id === chanAlphaM.id);
    assert.deepEqual(portalAlpha.models, [
      { id: "model-m", name: "Alpha M", endpoints: ["openai"], inputModalities: ["text"] },
    ]);

    const playModels = await app.inject({
      method: "GET",
      url: `/api/portal/playground/models?keyId=${keyAlphaM.apiKey.id}`,
      headers: { origin: ORIGIN, host: HOST, cookie: portalCookie },
    });
    assert.equal(playModels.statusCode, 200);
    assert.deepEqual(
      playModels.json().data.map((m: { id: string; owned_by: string }) => ({ id: m.id, owned_by: m.owned_by })),
      [{ id: "model-m", owned_by: "alpha" }],
    );

    // 6. Updating a channel immediately switches an existing key to the new provider on the next request.
    calls.length = 0;
    store.updateChannel(chanAlphaM.id, {
      name: "Alpha M Switched To Beta",
      ratio: "1",
      rule: { kind: "models", bindings: [{ providerId: "beta", modelId: "model-m" }] },
    });
    const switched = await chat(app, keyAlphaM.secret, "model-m", "after-switch");
    assert.equal(switched.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "beta");
  });

  it("scopes aliases per provider, applies alias price and channel ratio once, blocks direct target & retargeted unauthorized provider", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-channel-alias-bindings-"));
    const store = await AdminStore.open(dataDir);
    const calls: UpstreamCall[] = [];
    let failAlpha = false;

    const makeHandler = (id: string): ProviderHandler => ({
      id,
      async chatCompletions(request, connection) {
        const model =
          request.body && typeof request.body === "object" && "model" in request.body
            ? String(request.body.model)
            : "";
        calls.push({ providerId: id, connectionId: connection.connectionId, model });
        if (id === "alpha" && failAlpha) {
          return {
            status: 500,
            headers: { "content-type": "application/json" },
            body: textStream(JSON.stringify({ error: "alpha down" })),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          parseUsage: parseOpenAIChatUsage,
          body: textStream(JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 0 } })),
        };
      },
    });

    const alpha = store.createConnection("alpha", "Alpha");
    const beta = store.createConnection("beta", "Beta");
    for (const conn of [alpha, beta]) {
      store.putCredentials(conn.id, { token: conn.id }, conn.displayLabel ?? conn.id);
      store.setActive(conn.id, true);
    }
    store.replaceConnectionModels(alpha.id, [
      { id: "target-m", name: "Alpha Target", context_length: 8000, input_modalities: ["text"] },
      { id: "shadow-name", name: "Shadow Alpha" },
    ]);
    store.replaceConnectionModels(beta.id, [
      { id: "target-m", name: "Beta Target", context_length: 64000, input_modalities: ["text", "image"] },
    ]);
    store.setAdvertisedEndpointTypes("alpha", ["openai"]);
    store.setAdvertisedEndpointTypes("beta", ["openai", "openai-response"]);

    store.upsertModelAlias("fast flash", "target-m");
    store.upsertModelAlias("shadow-name", "target-m");

    const user = store.createUser({ email: "alias-user@example.com", name: "Alias User", password: "password1" });
    store.grantUsd(user.id, "10");

    // Ratio 2x, alias bound ONLY to alpha
    const chan = store.createChannel({
      name: "Alias Alpha Only",
      ratio: "2",
      rule: {
        kind: "models",
        bindings: [
          { providerId: "alpha", modelId: "fast flash" },
          { providerId: "beta", modelId: "shadow-name" },
        ],
      },
    });
    store.setUserChannels(user.id, [chan.id]);
    const key = store.createApiKey("alias-key", user.id, chan.id);

    const app = await buildApp({
      logger: false,
      store,
      providers: [makeHandler("alpha"), makeHandler("beta")],
      modelPrices: {
        ready: true,
        lookup(modelId) {
          if (modelId === "fast flash") {
            return { inputNanoPerMillion: 3_000_000_000, outputNanoPerMillion: 0 };
          }
          if (modelId === "target-m") {
            return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 0 };
          }
          return null;
        },
      },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    // Catalog shows alias with ONLY alpha's capabilities, without target display name or children.
    const listed = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${key.secret}` },
    });
    assert.equal(listed.statusCode, 200);
    const fastAlias = listed.json().data.find((m: { id: string }) => m.id === "fast flash");
    assert.equal(fastAlias.owned_by, "alpha");
    assert.equal(fastAlias.name, undefined);
    assert.equal(fastAlias.children, undefined);
    assert.equal(fastAlias.context_length, 8000);
    assert.deepEqual(fastAlias.supported_endpoint_types, ["openai"]);
    assert.deepEqual(fastAlias.input_modalities, ["text"]);

    // Call alias -> routes ONLY to alpha, bills alias price (3 USD/M) * ratio (2) for 1000 tokens = 0.006 USD
    const ok = await chat(app, key.secret, "fast flash", "hi");
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(calls.at(-1), { providerId: "alpha", connectionId: alpha.id, model: "target-m" });
    await waitForUserBalance(store, user.id, "9.994");

    // Alpha fails retryably -> MUST NOT fail over to beta!
    calls.length = 0;
    failAlpha = true;
    const failed = await chat(app, key.secret, "fast flash", "hi-fail");
    assert.equal(failed.statusCode, 500);
    assert.deepEqual(calls.map((c) => c.providerId), ["alpha"]);
    failAlpha = false;

    // Cannot directly call underlying target-m or beta/target-m or bypass shadow-name via alpha/shadow-name
    calls.length = 0;
    assert.equal((await chat(app, key.secret, "target-m", "hi")).statusCode, 403);
    assert.equal((await chat(app, key.secret, "beta/target-m", "hi")).statusCode, 403);
    assert.equal((await chat(app, key.secret, "alpha/shadow-name", "hi")).statusCode, 403);
    assert.equal(calls.length, 0);

    // Retarget alias "fast flash" to directed "beta/target-m" -> 403 before upstream & billing!
    store.upsertModelAlias("fast flash", "beta/target-m");
    const retargeted = await chat(app, key.secret, "fast flash", "after-retarget");
    assert.equal(retargeted.statusCode, 403);
    assert.equal(retargeted.json().error.message, "provider not available");
    assert.equal(calls.length, 0);

    // Offline unauthorized directed alias & offline unauthorized explicit pin still return 403 before pricing/admission!
    store.setActive(beta.id, false);
    const offlineRetargeted = await chat(app, key.secret, "fast flash", "offline-retarget");
    assert.equal(offlineRetargeted.statusCode, 403);
    assert.equal(offlineRetargeted.json().error.message, "provider not available");
    const offlinePin = await chat(app, key.secret, "beta/target-m", "offline-pin");
    assert.equal(offlinePin.statusCode, 403);
    assert.equal(calls.length, 0);
  });

  it("migrates legacy model-id channels atomically, preserves unpublished registered sources without activating them, isolates unmatched/new providers, and is idempotent across restarts", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-channel-legacy-migrate-"));
    let store = await AdminStore.open(dataDir);
    await seedTestAdmin(store);

    // Setup providers:
    // - alpha: 2 active enabled connections with "shared-m"
    // - beta: 1 INACTIVE connection with "shared-m" and "offline-only" (model disabled)
    // - delta: 1 active connection with needs_reauth status for "reauth-m"
    // - epsilon: 1 connection with NO credentials for "nocred-m"
    const alpha1 = store.createConnection("alpha", "Alpha 1");
    const alpha2 = store.createConnection("alpha", "Alpha 2");
    const betaOffline = store.createConnection("beta", "Beta Offline");
    const deltaReauth = store.createConnection("delta", "Delta Reauth");
    const epsilonNoCred = store.createConnection("epsilon", "Epsilon NoCred");
    store.putCredentials(alpha1.id, { token: "a1" }, "a1");
    store.putCredentials(alpha2.id, { token: "a2" }, "a2");
    store.putCredentials(betaOffline.id, { token: "b1" }, "b1");
    store.putCredentials(deltaReauth.id, { token: "d1" }, "d1");
    store.setActive(alpha1.id, true);
    store.setActive(alpha2.id, true);
    store.setActive(deltaReauth.id, true);
    store.setKeepalive(deltaReauth.id, "needs_reauth", "expired");
    // betaOffline stays active=0, epsilonNoCred has no credentials!
    store.replaceConnectionModels(alpha1.id, [{ id: "shared-m", name: "Shared M" }]);
    store.replaceConnectionModels(alpha2.id, [{ id: "shared-m", name: "Shared M" }]);
    store.replaceConnectionModels(betaOffline.id, [
      { id: "shared-m", name: "Shared M" },
      { id: "offline-only", name: "Offline Only" },
    ]);
    store.setConnectionModelsEnabled(betaOffline.id, ["shared-m", "offline-only"], false);
    store.replaceConnectionModels(deltaReauth.id, [{ id: "reauth-m", name: "Reauth M" }]);
    store.replaceConnectionModels(epsilonNoCred.id, [{ id: "nocred-m", name: "NoCred M" }]);

    // Aliases: one undirected, one directed to beta, one shadowing an alpha model with zero registered target sources
    store.upsertModelAlias("space alias", "shared-m");
    store.upsertModelAlias("beta pin alias", "beta/shared-m");
    store.replaceConnectionModels(alpha1.id, [
      { id: "shared-m", name: "Shared M" },
      { id: "shadowed-missing", name: "Shadowed Missing" },
    ]);
    store.upsertModelAlias("shadowed-missing", "nonexistent-target");

    const customer = store.createUser({ email: "legacy@example.com", name: "Legacy", password: "password1" });
    store.grantUsd(customer.id, "20");
    const unboundKey = store.createApiKey("unbound", customer.id);

    // Create placeholder channels then overwrite their model_rule directly in SQLite to simulate pre-upgrade DB!
    const chMixed = store.createChannel({ name: "Legacy Mixed", ratio: "1.5", rule: { kind: "all" } });
    const chAllOffline = store.createChannel({ name: "Legacy Offline", ratio: "2", rule: { kind: "all" } });
    const chOldProvider = store.createChannel({ name: "Legacy Provider Scoped", ratio: "1", rule: { kind: "all" } });
    const chAll = store.createChannel({ name: "Legacy All", ratio: "1", rule: { kind: "all" } });
    const chCorrupt = store.createChannel({ name: "Legacy Corrupt", ratio: "1", rule: { kind: "all" } });
    const chDeleted = store.createChannel({ name: "To Delete", ratio: "1", rule: { kind: "all" } });

    store.setUserChannels(customer.id, [chMixed.id, chAllOffline.id, chOldProvider.id, chAll.id, chCorrupt.id, chDeleted.id]);
    const keyMixed = store.createApiKey("k-mixed", customer.id, chMixed.id);
    const keyOffline = store.createApiKey("k-offline", customer.id, chAllOffline.id);
    const keyAll = store.createApiKey("k-all", customer.id, chAll.id);
    const keyCorrupt = store.createApiKey("k-corrupt", customer.id, chCorrupt.id);
    const keyDeleted = store.createApiKey("k-deleted", customer.id, chDeleted.id);
    store.deleteChannel(chDeleted.id);

    store.close();

    // Inject pre-upgrade JSON rules directly into SQLite
    const rawDb = new DatabaseSync(join(dataDir, "viate.sqlite"));
    const setRule = rawDb.prepare("UPDATE channels SET model_rule = ? WHERE id = ?");
    setRule.run(
      JSON.stringify({
        kind: "models",
        modelIds: ["shared-m", "orphan-model", "shadowed-missing", "space alias", "beta pin alias"],
      }),
      chMixed.id,
    );
    setRule.run(
      JSON.stringify({
        kind: "models",
        modelIds: ["offline-only", "reauth-m", "nocred-m"],
      }),
      chAllOffline.id,
    );
    setRule.run(
      JSON.stringify({
        kind: "models",
        providerId: "alpha",
        modelIds: ["shared-m"],
      }),
      chOldProvider.id,
    );
    setRule.run("{not-valid-json", chCorrupt.id);
    rawDb.close();

    // FIRST OPEN: triggers atomic legacy migration
    store = await AdminStore.open(dataDir);
    const cleanup = { app: null as App | null };
    closers.push(async () => {
      await cleanup.app?.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    // Beta, delta, epsilon MUST remain inactive/disabled/needs_reauth/without credentials!
    assert.equal(store.getConnection(betaOffline.id)?.active, false);
    assert.equal(
      store.getConnectionModels(betaOffline.id).models.every((m) => !m.enabled),
      true,
    );
    assert.equal(store.getConnection(deltaReauth.id)?.keepaliveStatus, "needs_reauth");
    assert.equal(store.getConnection(epsilonNoCred.id)?.hasCredentials, false);

    // Verify migrated rules
    assert.deepEqual(store.getChannel(chMixed.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "beta", modelId: "beta pin alias" },
        { providerId: "alpha", modelId: "shared-m" },
        { providerId: "beta", modelId: "shared-m" },
        { providerId: "alpha", modelId: "space alias" },
        { providerId: "beta", modelId: "space alias" },
      ],
      unmatchedModelIds: ["orphan-model", "shadowed-missing"],
    });
    assert.deepEqual(store.getChannel(chAllOffline.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "epsilon", modelId: "nocred-m" },
        { providerId: "beta", modelId: "offline-only" },
        { providerId: "delta", modelId: "reauth-m" },
      ],
    });
    // Legacy providerId restriction preserved (only alpha, NOT beta!)
    assert.deepEqual(store.getChannel(chOldProvider.id)?.rule, {
      kind: "models",
      bindings: [{ providerId: "alpha", modelId: "shared-m" }],
    });
    assert.deepEqual(store.getChannel(chAll.id)?.rule, { kind: "all" });
    // Corrupt JSON fails closed, NEVER falls back to all!
    assert.deepEqual(store.getChannel(chCorrupt.id)?.rule, { kind: "models", bindings: [] });

    // Customer grants, ratios, and key-channel bindings are unchanged
    assert.equal(store.channelView(store.getChannel(chMixed.id)!).ratio, "1.5");
    assert.equal(store.userHasChannel(customer.id, chMixed.id), true);
    assert.equal(
      store.listApiKeys(customer.id).find((k) => k.id === keyMixed.apiKey.id)?.channelId,
      chMixed.id,
    );

    // Add a NEW provider gamma publishing "shared-m" and "orphan-model" AFTER upgrade!
    const gamma = store.createConnection("gamma", "Gamma New");
    store.putCredentials(gamma.id, { token: "g1" }, "g1");
    store.setActive(gamma.id, true);
    store.replaceConnectionModels(gamma.id, [
      { id: "shared-m", name: "Gamma Shared" },
      { id: "orphan-model", name: "Gamma Orphan" },
    ]);

    // REOPEN #1 and REOPEN #2: must NOT expand to gamma or duplicate bindings!
    store.close();
    store = await AdminStore.open(dataDir);
    store.close();
    store = await AdminStore.open(dataDir);

    assert.deepEqual(store.getChannel(chMixed.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "beta", modelId: "beta pin alias" },
        { providerId: "alpha", modelId: "shared-m" },
        { providerId: "beta", modelId: "shared-m" },
        { providerId: "alpha", modelId: "space alias" },
        { providerId: "beta", modelId: "space alias" },
      ],
      unmatchedModelIds: ["orphan-model", "shadowed-missing"],
    });

    const calls: UpstreamCall[] = [];
    const makeHandler = (id: string): ProviderHandler => ({
      id,
      async chatCompletions(request, connection) {
        const model =
          request.body && typeof request.body === "object" && "model" in request.body
            ? String(request.body.model)
            : "";
        calls.push({ providerId: id, connectionId: connection.connectionId, model });
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          parseUsage: parseOpenAIChatUsage,
          body: textStream(JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 0 } })),
        };
      },
    });
    const app = await buildApp({
      logger: false,
      store,
      pluginManager: emptyPlugins(),
      providers: [makeHandler("alpha"), makeHandler("beta"), makeHandler("gamma")],
      modelPrices: {
        ready: true,
        lookup() {
          return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 0 };
        },
      },
    });
    cleanup.app = app;

    // Unmatched "orphan-model" stays blocked (403) even though gamma now publishes "orphan-model"!
    assert.equal((await chat(app, keyMixed.secret, "orphan-model", "hi")).statusCode, 403);
    // Gamma is NOT allowed for shared-m on keyMixed!
    assert.equal((await chat(app, keyMixed.secret, "gamma/shared-m", "hi")).statusCode, 403);
    // Corrupt channel key is blocked!
    assert.equal((await chat(app, keyCorrupt.secret, "shared-m", "hi")).statusCode, 403);
    // Deleted channel key is still blocked!
    assert.equal((await chat(app, keyDeleted.secret, "shared-m", "hi")).statusCode, 403);
    // "all" channel and unbound key CAN use gamma's newly published orphan-model!
    assert.equal((await chat(app, keyAll.secret, "orphan-model", "hi")).statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "gamma");
    assert.equal((await chat(app, unboundKey.secret, "orphan-model", "hi")).statusCode, 200);

    // Offline-only channel returns empty /v1/models while beta is offline
    const offlineBefore = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyOffline.secret}` },
    });
    assert.deepEqual(offlineBefore.json().data, []);

    // Recover beta (activate + enable models) -> original keys immediately work!
    store.setActive(betaOffline.id, true);
    store.setConnectionModelsEnabled(betaOffline.id, ["shared-m", "offline-only"], true);

    const offlineAfter = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyOffline.secret}` },
    });
    assert.deepEqual(
      offlineAfter.json().data.map((m: { id: string }) => m.id),
      ["offline-only"],
    );
    const offlineCall = await chat(app, keyOffline.secret, "offline-only", "recovered");
    assert.equal(offlineCall.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "beta");

    const betaPinCall = await chat(app, keyMixed.secret, "beta pin alias", "recovered-alias");
    assert.equal(betaPinCall.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "beta");

    // Admin removes beta from chMixed AND cleans up unmatched "orphan-model" via HTTP API
    const adminCookie = await loginCookie(app, testAdminAccount.email, testAdminAccount.password);
    const session = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { origin: ORIGIN, host: HOST, cookie: adminCookie },
    });
    const csrf = session.json().csrf as string;

    // Fabricating a fake unmatchedModelId on PUT or POST must fail with 400!
    const fakePut = await app.inject({
      method: "PUT",
      url: `/api/admin/channels/${chMixed.id}`,
      headers: { origin: ORIGIN, host: HOST, cookie: adminCookie, "x-viate-csrf": csrf },
      payload: {
        name: "Legacy Mixed",
        ratio: "1.5",
        rule: {
          kind: "models",
          bindings: [{ providerId: "alpha", modelId: "shared-m" }],
          unmatchedModelIds: ["fabricated-id"],
        },
      },
    });
    assert.equal(fakePut.statusCode, 400);

    const fakePost = await app.inject({
      method: "POST",
      url: "/api/admin/channels",
      headers: { origin: ORIGIN, host: HOST, cookie: adminCookie, "x-viate-csrf": csrf },
      payload: {
        name: "Bad New",
        ratio: "1",
        rule: {
          kind: "models",
          bindings: [{ providerId: "alpha", modelId: "shared-m" }],
          unmatchedModelIds: ["orphan-model"],
        },
      },
    });
    assert.equal(fakePost.statusCode, 400);

    // Valid PUT removing beta + removing unmatched orphan-model
    const cleanPut = await app.inject({
      method: "PUT",
      url: `/api/admin/channels/${chMixed.id}`,
      headers: { origin: ORIGIN, host: HOST, cookie: adminCookie, "x-viate-csrf": csrf },
      payload: {
        name: "Legacy Mixed",
        ratio: "1.5",
        rule: {
          kind: "models",
          bindings: [{ providerId: "alpha", modelId: "shared-m" }],
        },
      },
    });
    assert.equal(cleanPut.statusCode, 200);
    assert.deepEqual(cleanPut.json().channel.rule, {
      kind: "models",
      bindings: [{ providerId: "alpha", modelId: "shared-m" }],
    });

    // Restart DB again: removed beta & removed orphan-model MUST NOT come back!
    await app.close();
    cleanup.app = null;
    store.close();
    store = await AdminStore.open(dataDir);
    assert.deepEqual(store.getChannel(chMixed.id)?.rule, {
      kind: "models",
      bindings: [{ providerId: "alpha", modelId: "shared-m" }],
    });

    // Rebuild app and confirm beta is no longer usable on keyMixed even though beta is online!
    const app2 = await buildApp({
      logger: false,
      store,
      providers: [makeHandler("alpha"), makeHandler("beta"), makeHandler("gamma")],
      modelPrices: {
        ready: true,
        lookup() {
          return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 0 };
        },
      },
    });
    cleanup.app = app2;
    assert.equal((await chat(app2, keyMixed.secret, "beta/shared-m", "after-remove")).statusCode, 403);
    assert.equal((await chat(app2, keyMixed.secret, "alpha/shared-m", "after-remove")).statusCode, 200);

    // Revoking customer channel access still rejects the key
    store.setUserChannels(customer.id, []);
    assert.equal((await chat(app2, keyMixed.secret, "shared-m", "after-revoke")).statusCode, 403);
  });
});

function emptyPlugins(): PluginOperator {
  return {
    list: async () => [],
    add: async () => [],
    update: async () => [],
    remove: async () => [],
  };
}

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function chat(app: App, secret: string, model: string, prompt: string) {
  return app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: { authorization: `Bearer ${secret}` },
    payload: { model, messages: [{ role: "user", content: prompt }] },
  });
}

async function loginCookie(app: App, email: string, password: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: ORIGIN, host: HOST },
    payload: { email, password },
  });
  assert.equal(res.statusCode, 200);
  const setCookie = res.headers["set-cookie"];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return cookies.map((part) => String(part).split(";")[0]).join("; ");
}

async function waitForUserBalance(store: AdminStore, userId: string, expectedUsd: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if (store.getUser(userId)?.balanceUsd === expectedUsd) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(store.getUser(userId)?.balanceUsd, expectedUsd);
}

async function waitForRequestLog(
  store: AdminStore,
  match: (row: ReturnType<AdminStore["listRequestLogs"]>[number]) => boolean,
) {
  for (let i = 0; i < 60; i += 1) {
    const found = store.listRequestLogs().find(match);
    if (found) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const found = store.listRequestLogs().find(match);
  assert.ok(found, "expected request log entry");
  return found;
}
