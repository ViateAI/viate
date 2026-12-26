import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { parseOpenAIChatUsage, type ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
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

describe("plugin upstream identity and channel scoping", () => {
  const closers: Array<() => Promise<void>> = [];

  after(async () => {
    resetRoutingStateForTests();
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("isolates multiple upstreams under one plugin, preserves same-upstream multi-account failover, prevents hostname leaks, and fails closed on unresolved connections", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-upstreams-iso-"));
    const calls: UpstreamCall[] = [];
    const failConnections = new Set<string>();

    const compat = makeCompatProvider("openai-compatible", calls, failConnections);
    const classic = makeClassicProvider("deepseek", calls, failConnections);
    const compatB = makeCompatProvider("compat-b", calls, failConnections);

    const store = await AdminStore.open(dataDir, { providers: [compat, classic, compatB] });
    await seedTestAdmin(store);

    // 3 connections under openai-compatible:
    // - a1, a2 share upstream api.alpha.example (multi-account pool!)
    // - b1 is upstream api.beta.example (different capabilities)
    // - bad has malformed baseUrl -> resolveUpstream returns null (fail-closed)
    const a1 = store.createConnection("openai-compatible", "Alpha Key 1");
    const a2 = store.createConnection("openai-compatible", "Alpha Key 2");
    const b1 = store.createConnection("openai-compatible", "Beta Key 1");
    const bad = store.createConnection("openai-compatible", "Broken URL");
    const dsClassic = store.createConnection("deepseek", "DeepSeek Native");
    const compatBConn = store.createConnection("compat-b", "CompatB DeepSeek");

    store.putCredentials(a1.id, { baseUrl: "https://user:secret@API.Alpha.Example:443/v1?x=1", apiKey: "k-a1" }, "Alpha Key 1");
    store.putCredentials(a2.id, { baseUrl: "https://api.alpha.example/v1/chat", apiKey: "k-a2" }, "Alpha Key 2");
    store.putCredentials(b1.id, { baseUrl: "https://api.beta.example/v1", apiKey: "k-b1" }, "Beta Key 1");
    store.putCredentials(bad.id, { baseUrl: "not-a-url", apiKey: "k-bad" }, "Broken URL");
    store.putCredentials(dsClassic.id, { token: "ds" }, "DeepSeek Native");
    store.putCredentials(compatBConn.id, { baseUrl: "https://proxy.example/v1" }, "CompatB DeepSeek");
    store.setConnectionSettings(compatBConn.id, { upstreamProvider: "deepseek" });

    for (const c of [a1, a2, b1, bad, dsClassic, compatBConn]) {
      store.setActive(c.id, true);
    }

    store.replaceConnectionModels(a1.id, [
      { id: "model-m", name: "Alpha M", context_length: 8192, input_modalities: ["text"] },
    ]);
    store.replaceConnectionModels(a2.id, [
      { id: "model-m", name: "Alpha M", context_length: 8192, input_modalities: ["text"] },
    ]);
    store.replaceConnectionModels(b1.id, [
      { id: "model-m", name: "Beta M", context_length: 128000, input_modalities: ["text", "image"] },
    ]);
    store.replaceConnectionModels(bad.id, [
      { id: "model-m", name: "Bad M", context_length: 256000, input_modalities: ["text", "image"] },
    ]);
    store.replaceConnectionModels(dsClassic.id, [{ id: "shared-ds", name: "Native DS" }]);
    store.replaceConnectionModels(compatBConn.id, [{ id: "shared-ds", name: "CompatB DS" }]);

    store.setConnectionModelEndpointTypes(a1.id, "model-m", ["openai"]);
    store.setConnectionModelEndpointTypes(a2.id, "model-m", ["openai"]);
    store.setConnectionModelEndpointTypes(b1.id, "model-m", ["openai", "openai-response"]);
    store.setConnectionModelEndpointTypes(bad.id, "model-m", ["openai", "openai-image"]);
    store.upsertModelAlias("fast-m", "model-m");

    // Admin published-models channelSources must show ONLY 2 sources for openai-compatible (api.alpha.example, api.beta.example), NOT 3 and NOT bad!
    const publishedM = store.listAdminPublishedModels().find((m) => m.publicId === "model-m");
    assert.deepEqual(publishedM?.channelSources, [
      { providerId: "openai-compatible", upstreamId: "api.alpha.example", label: "api.alpha.example" },
      { providerId: "openai-compatible", upstreamId: "api.beta.example", label: "api.beta.example" },
    ]);

    const user = store.createUser({ email: "u@example.com", name: "U", password: "password1" });
    store.grantUsd(user.id, "20");
    const broke = store.createUser({ email: "broke@example.com", name: "Broke", password: "password1" });

    const chanAlpha = store.createChannel({
      name: "Alpha Upstream",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [
          { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "model-m" },
          { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "fast-m" },
        ],
      },
    });
    const chanBeta = store.createChannel({
      name: "Beta Upstream",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [{ providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "model-m" }],
      },
    });
    const chanBoth = store.createChannel({
      name: "Alpha + Beta",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [
          { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "model-m" },
          { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "model-m" },
        ],
      },
    });
    // Cross-plugin same-name isolation: compat-b with upstreamId "deepseek" MUST NOT access native plugin "deepseek"!
    const chanCompatBDs = store.createChannel({
      name: "CompatB DS",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [{ providerId: "compat-b", upstreamId: "deepseek", modelId: "shared-ds" }],
      },
    });

    store.setUserChannels(user.id, [chanAlpha.id, chanBeta.id, chanBoth.id, chanCompatBDs.id]);
    store.setUserChannels(broke.id, [chanAlpha.id]);

    const keyAlpha = store.createApiKey("k-alpha", user.id, chanAlpha.id);
    const keyBeta = store.createApiKey("k-beta", user.id, chanBeta.id);
    const keyBoth = store.createApiKey("k-both", user.id, chanBoth.id);
    const keyBrokeAlpha = store.createApiKey("k-broke", broke.id, chanAlpha.id);
    const keyCompatBDs = store.createApiKey("k-cb-ds", user.id, chanCompatBDs.id);

    const app = await buildApp({
      logger: false,
      store,
      pluginManager: emptyPlugins(),
      providers: [compat, classic, compatB],
      modelPrices: {
        ready: true,
        lookup() {
          return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 0 };
        },
      },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    // 1. Customer catalog, portal channels, and playground models reflect ONLY alpha capabilities and NEVER leak upstream domains!
    const v1Alpha = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyAlpha.secret}` },
    });
    assert.equal(v1Alpha.statusCode, 200);
    const v1AlphaText = v1Alpha.body;
    assert.equal(v1AlphaText.includes("api.alpha.example"), false);
    assert.equal(v1AlphaText.includes("api.beta.example"), false);
    const v1M = v1Alpha.json().data.find((m: { id: string }) => m.id === "model-m");
    assert.equal(v1M.owned_by, "openai-compatible");
    assert.equal(v1M.children, undefined);
    assert.equal(v1M.context_length, 8192);
    assert.deepEqual(v1M.supported_endpoint_types, ["openai"]);
    assert.deepEqual(v1M.input_modalities, ["text"]);

    const portalCookie = await loginCookie(app, "u@example.com", "password1");
    const portalRes = await app.inject({
      method: "GET",
      url: "/api/portal/channels",
      headers: { origin: ORIGIN, host: HOST, cookie: portalCookie },
    });
    assert.equal(portalRes.statusCode, 200);
    assert.equal(portalRes.body.includes("api.alpha.example"), false);
    assert.equal(portalRes.body.includes("api.beta.example"), false);
    const portalAlpha = portalRes.json().channels.find((c: { id: string }) => c.id === chanAlpha.id);
    assert.deepEqual(portalAlpha.models, [
      { id: "fast-m", endpoints: ["openai"], inputModalities: ["text"] },
      { id: "model-m", name: "Alpha M", endpoints: ["openai"], inputModalities: ["text"] },
    ]);

    // 2. Same-upstream multi-account failover: a1 fails -> switches to a2 (NEVER b1 or bad)!
    calls.length = 0;
    failConnections.add(a1.id);
    const failoverWithinAlpha = await chat(app, keyAlpha.secret, "model-m", "same-pool");
    assert.equal(failoverWithinAlpha.statusCode, 200);
    assert.deepEqual(
      calls.map((c) => c.connectionId),
      [a1.id, a2.id],
    );

    // 3. Poison LKGP & sticky with b1 (via chanBeta), then fail BOTH a1 and a2 -> chanAlpha tries ONLY [a1, a2], NEVER b1!
    calls.length = 0;
    const betaOk = await chat(app, keyBeta.secret, "model-m", "sticky-shared-prompt");
    assert.equal(betaOk.statusCode, 200);
    assert.equal(calls.at(-1)?.connectionId, b1.id);

    calls.length = 0;
    failConnections.add(a2.id);
    const alphaBothDown = await chat(app, keyAlpha.secret, "model-m", "sticky-shared-prompt");
    assert.equal(alphaBothDown.statusCode, 503);
    assert.deepEqual(
      calls.map((c) => c.connectionId).sort(),
      [a1.id, a2.id].sort(),
    );
    assert.equal(alphaBothDown.body.includes("api.alpha.example"), false);
    assert.equal(alphaBothDown.body.includes("api.beta.example"), false);

    // Alias "fast-m" also stays strictly within [a1, a2] and NEVER crosses to b1!
    calls.length = 0;
    const aliasBothDown = await chat(app, keyAlpha.secret, "fast-m", "sticky-shared-prompt");
    assert.equal(aliasBothDown.statusCode, 503);
    assert.deepEqual(
      calls.map((c) => c.connectionId).sort(),
      [a1.id, a2.id].sort(),
    );

    // 4. Dual-selected channel (Alpha + Beta): customer sees ONE model, no upstream hostnames, and fails over a1/a2 -> b1!
    const v1Both = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${keyBoth.secret}` },
    });
    assert.equal(v1Both.statusCode, 200);
    assert.equal(v1Both.body.includes("api.alpha.example"), false);
    assert.equal(v1Both.body.includes("api.beta.example"), false);
    assert.equal(v1Both.json().data.length, 1);
    assert.equal(v1Both.json().data[0].owned_by, "openai-compatible");
    assert.equal(v1Both.json().data[0].children, undefined);

    calls.length = 0;
    store.setLkgp("model-m", "openai-compatible", a1.id);
    const dualFailover = await chat(app, keyBoth.secret, "model-m", "dual-failover");
    assert.equal(dualFailover.statusCode, 200);
    assert.equal(calls.at(-1)?.connectionId, b1.id);
    assert.equal(calls.some((c) => c.connectionId === bad.id), false);

    failConnections.clear();

    // 5. Explicit pin openai-compatible/model-m on chanAlpha:
    //    - When alpha online: routes ONLY to a1/a2 (never b1)
    //    - When alpha offline & beta online: returns 403 BEFORE pricing/admission (even on 0-balance key!)
    calls.length = 0;
    const pinAlphaOk = await chat(app, keyAlpha.secret, "openai-compatible/model-m", "pin-ok");
    assert.equal(pinAlphaOk.statusCode, 200);
    assert.equal([a1.id, a2.id].includes(calls.at(-1)!.connectionId), true);

    store.setActive(a1.id, false);
    store.setActive(a2.id, false);
    calls.length = 0;
    const pinAlphaOffline = await chat(app, keyBrokeAlpha.secret, "openai-compatible/model-m", "pin-denied");
    assert.equal(pinAlphaOffline.statusCode, 403);
    assert.equal(pinAlphaOffline.json().error.message, "provider not available");
    assert.equal(calls.length, 0);
    store.setActive(a1.id, true);
    store.setActive(a2.id, true);

    // 6. Cross-plugin same-name isolation: compat-b/deepseek cannot hit native deepseek plugin!
    calls.length = 0;
    const cbCall = await chat(app, keyCompatBDs.secret, "shared-ds", "hi");
    assert.equal(cbCall.statusCode, 200);
    assert.equal(calls.at(-1)?.providerId, "compat-b");
    const cbPinNative = await chat(app, keyCompatBDs.secret, "deepseek/shared-ds", "hi");
    assert.equal(cbPinNative.statusCode, 403);
    assert.equal(cbPinNative.json().error.message, "provider not available");

    // 7. Admin API rejects coarse binding for resolver-capable plugin and rejects upstreamId on classic plugin
    const adminCookie = await loginCookie(app, testAdminAccount.email, testAdminAccount.password);
    const csrf = (
      await app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { origin: ORIGIN, host: HOST, cookie: adminCookie },
      })
    ).json().csrf as string;

    const coarseReject = await app.inject({
      method: "POST",
      url: "/api/admin/channels",
      headers: { origin: ORIGIN, host: HOST, cookie: adminCookie, "x-viate-csrf": csrf },
      payload: {
        name: "Invalid Coarse",
        ratio: "1",
        rule: { kind: "models", bindings: [{ providerId: "openai-compatible", modelId: "model-m" }] },
      },
    });
    assert.equal(coarseReject.statusCode, 400);

    const classicWithUpstreamReject = await app.inject({
      method: "POST",
      url: "/api/admin/channels",
      headers: { origin: ORIGIN, host: HOST, cookie: adminCookie, "x-viate-csrf": csrf },
      payload: {
        name: "Invalid Classic Upstream",
        ratio: "1",
        rule: { kind: "models", bindings: [{ providerId: "deepseek", upstreamId: "x", modelId: "shared-ds" }] },
      },
    });
    assert.equal(classicWithUpstreamReject.statusCode, 400);

    // 8. Renaming displayLabel does NOT affect authorization; changing baseUrl or override DOES revoke old channel access!
    calls.length = 0;
    store.setDisplayLabel(a1.id, "Completely Different Display Name");
    store.setActive(a2.id, false);
    assert.equal((await chat(app, keyAlpha.secret, "model-m", "after-rename")).statusCode, 200);
    assert.equal(calls.at(-1)?.connectionId, a1.id);

    // Change a1's baseUrl to a new upstream -> old chanAlpha (bound to api.alpha.example) loses access immediately!
    store.putCredentials(a1.id, { baseUrl: "https://api.new-upstream.example/v1", apiKey: "k-a1" }, "Alpha Key 1");
    calls.length = 0;
    assert.equal((await chat(app, keyAlpha.secret, "model-m", "after-url-change")).statusCode, 403);
    assert.equal(calls.length, 0);

    // Override merges a1 back into api.alpha.example -> works again; clearing override restores api.new-upstream.example -> 403 again!
    store.setConnectionSettings(a1.id, { upstreamProvider: "api.alpha.example" });
    assert.equal((await chat(app, keyAlpha.secret, "model-m", "after-merge-override")).statusCode, 200);
    store.setConnectionSettings(a1.id, { upstreamProvider: "" });
    assert.equal((await chat(app, keyAlpha.secret, "model-m", "after-clear-override")).statusCode, 403);

    // Verify request logs never store upstream hostnames in providerId or error fields
    const logsText = JSON.stringify(store.listRequestLogs());
    assert.equal(logsText.includes("api.alpha.example"), false);
    assert.equal(logsText.includes("api.beta.example"), false);
    assert.equal(logsText.includes("api.new-upstream.example"), false);
  });

  it("supports manual split on same domain, manual merge across domains, non-default ports, and string setting validation via admin HTTP API", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-upstreams-settings-"));
    const calls: UpstreamCall[] = [];
    const compat = makeCompatProvider("openai-compatible", calls, new Set());
    const store = await AdminStore.open(dataDir, { providers: [compat] });
    await seedTestAdmin(store);

    const app = await buildApp({
      logger: false,
      store,
      pluginManager: emptyPlugins(),
      providers: [compat],
      modelPrices: { ready: true, lookup: () => ({ inputNanoPerMillion: 0, outputNanoPerMillion: 0 }) },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const adminCookie = await loginCookie(app, testAdminAccount.email, testAdminAccount.password);
    const csrf = (
      await app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { origin: ORIGIN, host: HOST, cookie: adminCookie },
      })
    ).json().csrf as string;
    const headers = { origin: ORIGIN, host: HOST, cookie: adminCookie, "x-viate-csrf": csrf };

    // Create two connections on SAME host split via upstreamProvider override right at POST /api/admin/connections!
    const teamA = await app.inject({
      method: "POST",
      url: "/api/admin/connections",
      headers,
      payload: {
        providerId: "openai-compatible",
        displayLabel: "Team A",
        credentials: { baseUrl: "https://gateway.example.com/team-a/v1" },
        settings: { upstreamProvider: "Team-A" },
      },
    });
    assert.equal(teamA.statusCode, 200);
    assert.equal(teamA.json().connection.upstreamId, "team-a");
    assert.equal(teamA.json().connection.upstreamLabel, "Team-A");

    const teamB = await app.inject({
      method: "POST",
      url: "/api/admin/connections",
      headers,
      payload: {
        providerId: "openai-compatible",
        displayLabel: "Team B",
        credentials: { baseUrl: "https://gateway.example.com/team-b/v1" },
        settings: { upstreamProvider: "Team-B" },
      },
    });
    assert.equal(teamB.statusCode, 200);
    assert.equal(teamB.json().connection.upstreamId, "team-b");

    // Non-default port stays distinct from default port
    const port8443 = await app.inject({
      method: "POST",
      url: "/api/admin/connections",
      headers,
      payload: {
        providerId: "openai-compatible",
        credentials: { baseUrl: "https://gateway.example.com:8443/v1" },
      },
    });
    assert.equal(port8443.statusCode, 200);
    assert.equal(port8443.json().connection.upstreamId, "gateway.example.com:8443");

    // Reject control chars, non-strings, and over-maxLength values in string settings
    const badSetting = await app.inject({
      method: "PUT",
      url: `/api/admin/connections/${teamA.json().connection.id}/settings`,
      headers,
      payload: { settings: { upstreamProvider: "bad\nvalue" } },
    });
    assert.equal(badSetting.statusCode, 400);

    const nonStringSetting = await app.inject({
      method: "PUT",
      url: `/api/admin/connections/${teamA.json().connection.id}/settings`,
      headers,
      payload: { settings: { upstreamProvider: 42 } },
    });
    assert.equal(nonStringSetting.statusCode, 400);

    const tooLongSetting = await app.inject({
      method: "PUT",
      url: `/api/admin/connections/${teamA.json().connection.id}/settings`,
      headers,
      payload: { settings: { upstreamProvider: "a".repeat(121) } },
    });
    assert.equal(tooLongSetting.statusCode, 400);

    // Clear override via settings: null -> reverts to normalized host gateway.example.com
    const restored = await app.inject({
      method: "PUT",
      url: `/api/admin/connections/${teamA.json().connection.id}/settings`,
      headers,
      payload: { settings: null },
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().connection.upstreamId, "gateway.example.com");
  });

  it("migrates BOTH original modelIds rules and trial coarse (providerId+modelId) rules across staged upgrades, hot reloads, and restarts without privilege expansion", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-upstreams-migrate-"));
    const calls: UpstreamCall[] = [];
    const oldCompatNoResolver = makeClassicProvider("openai-compatible", calls, new Set());
    const newCompatWithResolver = makeCompatProvider("openai-compatible", calls, new Set());
    const classicXai = makeClassicProvider("xai", calls, new Set());

    // Step 0: Seed DB with registered connections (online alpha, offline beta, unresolved no-cred, classic xai)
    let store = await AdminStore.open(dataDir);
    const a1 = store.createConnection("openai-compatible", "Alpha Online");
    const bOffline = store.createConnection("openai-compatible", "Beta Offline");
    const cNoCred = store.createConnection("openai-compatible", "No Cred Unresolved");
    const xaiOffline = store.createConnection("xai", "XAI Offline");

    store.putCredentials(a1.id, { baseUrl: "https://api.alpha.example/v1" }, "Alpha Online");
    store.putCredentials(bOffline.id, { baseUrl: "https://api.beta.example/v1" }, "Beta Offline");
    store.putCredentials(xaiOffline.id, { token: "x" }, "XAI Offline");
    store.setActive(a1.id, true);
    // bOffline, cNoCred, xaiOffline stay inactive!

    store.replaceConnectionModels(a1.id, [{ id: "shared-m", name: "M" }]);
    store.replaceConnectionModels(bOffline.id, [
      { id: "shared-m", name: "M" },
      { id: "beta-only", name: "Beta Only" },
    ]);
    store.setConnectionModelsEnabled(bOffline.id, ["shared-m", "beta-only"], false);
    store.replaceConnectionModels(cNoCred.id, [{ id: "unresolved-only", name: "Unresolved Only" }]);
    store.replaceConnectionModels(xaiOffline.id, [{ id: "shared-m", name: "XAI M" }]);

    const chOriginalMain = store.createChannel({ name: "Original Main", ratio: "1", rule: { kind: "all" } });
    const chTrialCoarse = store.createChannel({ name: "Trial Coarse", ratio: "1", rule: { kind: "all" } });
    const chUnresolvedCoarse = store.createChannel({ name: "Unresolved Coarse", ratio: "1", rule: { kind: "all" } });
    const user = store.createUser({ email: "mig@example.com", name: "Mig", password: "password1" });
    store.grantUsd(user.id, "20");
    store.setUserChannels(user.id, [chOriginalMain.id, chTrialCoarse.id, chUnresolvedCoarse.id]);
    const keyOriginal = store.createApiKey("k-orig", user.id, chOriginalMain.id);
    const keyTrial = store.createApiKey("k-trial", user.id, chTrialCoarse.id);
    store.close();

    // Inject BOTH historical rule formats into SQLite!
    const rawDb = new DatabaseSync(join(dataDir, "viate.sqlite"));
    const setRule = rawDb.prepare("UPDATE channels SET model_rule = ? WHERE id = ?");
    setRule.run(
      JSON.stringify({ kind: "models", modelIds: ["shared-m", "beta-only", "unresolved-only", "zero-source"] }),
      chOriginalMain.id,
    );
    setRule.run(
      JSON.stringify({
        kind: "models",
        bindings: [
          { providerId: "openai-compatible", modelId: "shared-m" },
          { providerId: "openai-compatible", modelId: "beta-only" },
          { providerId: "xai", modelId: "shared-m" },
        ],
      }),
      chTrialCoarse.id,
    );
    setRule.run(
      JSON.stringify({
        kind: "models",
        bindings: [{ providerId: "openai-compatible", modelId: "unresolved-only" }],
      }),
      chUnresolvedCoarse.id,
    );
    rawDb.close();

    // Step 1 (Staged Upgrade Phase 1): Gateway boots with OLD openai-compatible (no resolveUpstream yet!)
    store = await AdminStore.open(dataDir, { providers: [oldCompatNoResolver, classicXai] });
    // Original Main migrated to coarse bindings while plugin is still old
    assert.deepEqual(store.getChannel(chOriginalMain.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "openai-compatible", modelId: "beta-only" },
        { providerId: "openai-compatible", modelId: "shared-m" },
        { providerId: "xai", modelId: "shared-m" },
        { providerId: "openai-compatible", modelId: "unresolved-only" },
      ],
      unmatchedModelIds: ["zero-source"],
    });
    // Offline connections stay offline!
    assert.equal(store.getConnection(bOffline.id)?.active, false);

    // Step 2 (Staged Upgrade Phase 2): Plugin hot-reloads to NEW openai-compatible WITH resolveUpstream!
    const liveProviders = new Map<string, ProviderHandler>([
      ["openai-compatible", newCompatWithResolver],
      ["xai", classicXai],
    ]);
    store.setProviderLookup((id) => liveProviders.get(id));
    store.reconcileLegacyChannelRules();

    // BOTH original-main and trial-coarse channels atomically expanded ONCE to registered upstreams!
    assert.deepEqual(store.getChannel(chOriginalMain.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "beta-only" },
        { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "shared-m" },
        { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "shared-m" },
        { providerId: "xai", modelId: "shared-m" },
      ],
      unmatchedModelIds: ["unresolved-only", "zero-source"],
    });
    assert.deepEqual(store.getChannel(chTrialCoarse.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "beta-only" },
        { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "shared-m" },
        { providerId: "openai-compatible", upstreamId: "api.beta.example", modelId: "shared-m" },
        { providerId: "xai", modelId: "shared-m" },
      ],
    });
    // Unresolved-only coarse binding could NOT expand -> dropped & recorded in unmatchedModelIds (fail-closed!)
    assert.deepEqual(store.getChannel(chUnresolvedCoarse.id)?.rule, {
      kind: "models",
      bindings: [],
      unmatchedModelIds: ["unresolved-only"],
    });
    // Beta and XAI MUST remain inactive/disabled!
    assert.equal(store.getConnection(bOffline.id)?.active, false);
    assert.equal(store.getConnectionModels(bOffline.id).models.every((m) => !m.enabled), true);

    // Step 3: Add a NEW upstream gamma publishing shared-m, remove beta from chTrialCoarse, then restart & hot-reload TWICE!
    const gammaNew = store.createConnection("openai-compatible", "Gamma New");
    store.putCredentials(gammaNew.id, { baseUrl: "https://api.gamma.example/v1" }, "Gamma New");
    store.setActive(gammaNew.id, true);
    store.replaceConnectionModels(gammaNew.id, [
      { id: "shared-m", name: "Gamma M" },
      { id: "unresolved-only", name: "Gamma Unresolved" },
    ]);

    store.updateChannel(chTrialCoarse.id, {
      name: "Trial Coarse",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [
          { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "shared-m" },
          { providerId: "xai", modelId: "shared-m" },
        ],
      },
    });

    // Restart #1 & #2 + reconcile hot-reload calls -> MUST NOT add gamma, MUST NOT restore beta!
    store.close();
    store = await AdminStore.open(dataDir, { providers: [newCompatWithResolver, classicXai] });
    store.reconcileLegacyChannelRules();
    store.close();
    store = await AdminStore.open(dataDir, { providers: [newCompatWithResolver, classicXai] });
    store.reconcileLegacyChannelRules();

    assert.deepEqual(store.getChannel(chTrialCoarse.id)?.rule, {
      kind: "models",
      bindings: [
        { providerId: "openai-compatible", upstreamId: "api.alpha.example", modelId: "shared-m" },
        { providerId: "xai", modelId: "shared-m" },
      ],
    });
    assert.equal(
      store.getChannel(chOriginalMain.id)?.rule.kind === "models" &&
        store.getChannel(chOriginalMain.id)!.rule.kind === "models" &&
        (store.getChannel(chOriginalMain.id)!.rule as { bindings: Array<{ upstreamId?: string }> }).bindings.some(
          (b) => b.upstreamId === "api.gamma.example",
        ),
      false,
    );

    // Activate beta -> chOriginalMain (kept beta) immediately works for beta-only; chTrialCoarse (removed beta) cannot use beta or gamma!
    store.setActive(bOffline.id, true);
    store.setConnectionModelsEnabled(bOffline.id, ["shared-m", "beta-only"], true);

    const app = await buildApp({
      logger: false,
      store,
      providers: [newCompatWithResolver, classicXai],
      modelPrices: { ready: true, lookup: () => ({ inputNanoPerMillion: 0, outputNanoPerMillion: 0 }) },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    calls.length = 0;
    assert.equal((await chat(app, keyOriginal.secret, "beta-only", "recovered")).statusCode, 200);
    assert.equal(calls.at(-1)?.connectionId, bOffline.id);

    // chTrialCoarse removed beta, and gamma was added later -> only a1 is allowed; deactivate a1 -> 403 (never touches beta or gamma!)
    store.setActive(a1.id, false);
    calls.length = 0;
    assert.equal((await chat(app, keyTrial.secret, "shared-m", "no-leak-to-beta-or-gamma")).statusCode, 403);
    assert.equal(calls.length, 0);
    // Unmatched "unresolved-only" stays blocked even though gamma now publishes it!
    assert.equal((await chat(app, keyOriginal.secret, "unresolved-only", "still-blocked")).statusCode, 403);
  });

  it("integrates end-to-end with the real built @viateai/plugin-openai-compatible plugin across two live upstream HTTP servers", async (t) => {
    resetRoutingStateForTests();
    const pluginEntry = process.env.VIATE_OPENAI_COMPAT_PLUGIN_PATH?.trim() ?? "";
    if (!pluginEntry || !existsSync(pluginEntry)) {
      t.skip("set VIATE_OPENAI_COMPAT_PLUGIN_PATH to an @viateai/plugin-openai-compatible dist/index.js entry to run");
      return;
    }
    const mod = (await import(pathToFileURL(pluginEntry).href)) as {
      default: { id: string; register: (ctx: { registerProvider: (p: ProviderHandler) => void; log: unknown }) => void | Promise<void> };
    };
    let realProvider: ProviderHandler | undefined;
    await mod.default.register({
      registerProvider(p) {
        realProvider = p;
      },
      log: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
    });
    assert.ok(realProvider);
    assert.equal(realProvider.id, "openai-compatible");
    assert.equal(typeof realProvider.resolveUpstream, "function");

    const hitsA: string[] = [];
    const hitsB: string[] = [];
    const srvA = await startMockOpenAi(hitsA, "reply-from-A");
    const srvB = await startMockOpenAi(hitsB, "reply-from-B");
    const dataDir = await mkdtemp(join(tmpdir(), "viate-real-compat-"));
    const store = await AdminStore.open(dataDir, { providers: [realProvider] });
    const app = await buildApp({
      logger: false,
      store,
      providers: [realProvider],
      modelPrices: { ready: true, lookup: () => ({ inputNanoPerMillion: 0, outputNanoPerMillion: 0 }) },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await srvA.close();
      await srvB.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const connA = store.createConnection("openai-compatible", "Upstream A");
    const connB = store.createConnection("openai-compatible", "Upstream B");
    store.putCredentials(connA.id, { baseUrl: srvA.url, apiKey: "key-a" }, "Upstream A");
    store.putCredentials(connB.id, { baseUrl: srvB.url, apiKey: "key-b" }, "Upstream B");
    store.setActive(connA.id, true);
    store.setActive(connB.id, true);
    store.replaceConnectionModels(connA.id, [{ id: "gpt-4o", name: "GPT-4o A" }]);
    store.replaceConnectionModels(connB.id, [{ id: "gpt-4o", name: "GPT-4o B" }]);

    // Verify real plugin resolved distinct non-default ports 127.0.0.1:<portA> vs 127.0.0.1:<portB>
    const viewA = store.connectionAdminView(store.getConnection(connA.id)!);
    const viewB = store.connectionAdminView(store.getConnection(connB.id)!);
    assert.equal(viewA.upstreamId, `127.0.0.1:${srvA.port}`);
    assert.equal(viewB.upstreamId, `127.0.0.1:${srvB.port}`);
    assert.notEqual(viewA.upstreamId, viewB.upstreamId);

    const user = store.createUser({ email: "real@example.com", name: "Real", password: "password1" });
    store.grantUsd(user.id, "10");
    const chanA = store.createChannel({
      name: "Only A",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [{ providerId: "openai-compatible", upstreamId: viewA.upstreamId!, modelId: "gpt-4o" }],
      },
    });
    const chanB = store.createChannel({
      name: "Only B",
      ratio: "1",
      rule: {
        kind: "models",
        bindings: [{ providerId: "openai-compatible", upstreamId: viewB.upstreamId!, modelId: "gpt-4o" }],
      },
    });
    store.setUserChannels(user.id, [chanA.id, chanB.id]);
    const keyA = store.createApiKey("key-a", user.id, chanA.id);
    const keyB = store.createApiKey("key-b", user.id, chanB.id);

    const resA = await chat(app, keyA.secret, "gpt-4o", "hello A");
    assert.equal(resA.statusCode, 200);
    assert.equal(resA.json().choices[0].message.content, "reply-from-A");
    assert.equal(hitsA.length, 1);
    assert.equal(hitsB.length, 0);

    const resB = await chat(app, keyB.secret, "gpt-4o", "hello B");
    assert.equal(resB.statusCode, 200);
    assert.equal(resB.json().choices[0].message.content, "reply-from-B");
    assert.equal(hitsB.length, 1);
  });

  it("fails closed when resolveUpstream throws or returns invalid ids, and reconciles via PluginRuntime reload subscription", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-upstreams-failclosed-"));
    const calls: UpstreamCall[] = [];
    const flakyResolver: ProviderHandler = {
      ...makeClassicProvider("flaky", calls, new Set()),
      resolveUpstream(input) {
        const mode = (input.credentials as { mode?: string } | null)?.mode;
        if (mode === "throw") throw new Error("resolver exploded");
        if (mode === "empty") return { id: "   " };
        if (mode === "long") return { id: "a".repeat(201) };
        if (mode === "ctrl") return { id: "bad\nid" };
        if (mode === "ok") return { id: "good.upstream", label: "Good Upstream" };
        return null;
      },
    };

    const store = await AdminStore.open(dataDir, { providers: [flakyResolver] });
    const cThrow = store.createConnection("flaky", "Throw");
    const cEmpty = store.createConnection("flaky", "Empty");
    const cLong = store.createConnection("flaky", "Long");
    const cCtrl = store.createConnection("flaky", "Ctrl");
    const cOk = store.createConnection("flaky", "Ok");

    store.putCredentials(cThrow.id, { mode: "throw" }, "Throw");
    store.putCredentials(cEmpty.id, { mode: "empty" }, "Empty");
    store.putCredentials(cLong.id, { mode: "long" }, "Long");
    store.putCredentials(cCtrl.id, { mode: "ctrl" }, "Ctrl");
    store.putCredentials(cOk.id, { mode: "ok" }, "Ok");
    for (const c of [cThrow, cEmpty, cLong, cCtrl, cOk]) {
      store.setActive(c.id, true);
      store.replaceConnectionModels(c.id, [{ id: "m-test", name: "M" }]);
    }

    for (const bad of [cThrow, cEmpty, cLong, cCtrl]) {
      const view = store.connectionAdminView(store.getConnection(bad.id)!);
      assert.equal(view.upstreamStatus, "unresolved");
      assert.equal(view.upstreamId, null);
    }
    const okView = store.connectionAdminView(store.getConnection(cOk.id)!);
    assert.equal(okView.upstreamStatus, "upstream");
    assert.equal(okView.upstreamId, "good.upstream");

    // channelSources must ONLY expose good.upstream (all 4 invalid/throwing connections excluded)
    const pub = store.listAdminPublishedModels().find((m) => m.publicId === "m-test");
    assert.deepEqual(pub?.channelSources, [
      { providerId: "flaky", upstreamId: "good.upstream", label: "Good Upstream" },
    ]);

    // Verify PluginRuntime.subscribe triggers automatic reconcileLegacyChannelRules on hot-reload!
    const oldCompat = makeClassicProvider("hot-compat", calls, new Set());
    const newCompat = makeCompatProvider("hot-compat", calls, new Set());
    const hotConn = store.createConnection("hot-compat", "Hot Conn");
    store.putCredentials(hotConn.id, { baseUrl: "https://hot.example/v1" }, "Hot Conn");
    store.setActive(hotConn.id, true);
    store.replaceConnectionModels(hotConn.id, [{ id: "hot-model", name: "Hot" }]);

    // Create a coarse trial channel while plugin has NO resolveUpstream yet
    const listeners: Array<() => void | Promise<void>> = [];
    const runtimeProviders = new Map<string, ProviderHandler>([
      ["flaky", flakyResolver],
      ["hot-compat", oldCompat],
    ]);
    const fakeRuntime = {
      providers: runtimeProviders,
      failures: [],
      generation: "gen-1",
      subscribe(fn: () => void | Promise<void>) {
        listeners.push(fn);
      },
      stop() {},
      async reload() {
        for (const fn of listeners) {
          await fn();
        }
        return { generation: "gen-2", plugins: [], failures: [] };
      },
    };

    const app = await buildApp({
      logger: false,
      store,
      pluginRuntime: fakeRuntime as unknown as import("./plugin-runtime.js").PluginRuntime,
      modelPrices: { ready: true, lookup: () => ({ inputNanoPerMillion: 0, outputNanoPerMillion: 0 }) },
    });
    closers.push(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const hotChan = store.createChannel({
      name: "Hot Coarse",
      ratio: "1",
      rule: { kind: "models", bindings: [{ providerId: "hot-compat", modelId: "hot-model" }] },
    });
    assert.deepEqual(hotChan.rule, {
      kind: "models",
      bindings: [{ providerId: "hot-compat", modelId: "hot-model" }],
    });

    // Swap provider to resolver-capable version and fire PluginRuntime reload
    runtimeProviders.set("hot-compat", newCompat);
    await fakeRuntime.reload();

    assert.deepEqual(store.getChannel(hotChan.id)?.rule, {
      kind: "models",
      bindings: [{ providerId: "hot-compat", upstreamId: "hot.example", modelId: "hot-model" }],
    });
  });
});

function makeCompatProvider(
  id: string,
  calls: UpstreamCall[],
  failConnections: Set<string>,
): ProviderHandler {
  return {
    id,
    connectionSettings: [
      {
        key: "upstreamProvider",
        label: "Upstream provider",
        kind: "string",
        defaultValue: "",
        maxLength: 120,
      },
    ],
    resolveUpstream(input) {
      const override =
        typeof input.settings.upstreamProvider === "string" ? input.settings.upstreamProvider.trim() : "";
      if (override) {
        return { id: override.toLowerCase(), label: override };
      }
      if (!input.credentials || typeof input.credentials !== "object") {
        return null;
      }
      const rawUrl = "baseUrl" in input.credentials && typeof input.credentials.baseUrl === "string"
        ? input.credentials.baseUrl.trim()
        : "";
      if (!rawUrl) {
        return null;
      }
      try {
        const url = new URL(rawUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          return null;
        }
        const host = url.hostname.replace(/\.$/, "").toLowerCase();
        const normalized = url.port ? `${host}:${url.port}` : host;
        return { id: normalized, label: normalized };
      } catch {
        return null;
      }
    },
    async chatCompletions(request, connection) {
      const model =
        request.body && typeof request.body === "object" && "model" in request.body
          ? String(request.body.model)
          : "";
      calls.push({ providerId: id, connectionId: connection.connectionId, model });
      if (failConnections.has(connection.connectionId)) {
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: textStream(JSON.stringify({ error: "retryable failure" })),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        parseUsage: parseOpenAIChatUsage,
        body: textStream(
          JSON.stringify({
            id: `resp-${connection.connectionId}`,
            model,
            choices: [{ index: 0, message: { role: "assistant", content: `ok-${connection.connectionId}` } }],
            usage: { prompt_tokens: 1000, completion_tokens: 0 },
          }),
        ),
      };
    },
  };
}

function makeClassicProvider(
  id: string,
  calls: UpstreamCall[],
  failConnections: Set<string>,
): ProviderHandler {
  return {
    id,
    async chatCompletions(request, connection) {
      const model =
        request.body && typeof request.body === "object" && "model" in request.body
          ? String(request.body.model)
          : "";
      calls.push({ providerId: id, connectionId: connection.connectionId, model });
      if (failConnections.has(connection.connectionId)) {
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: textStream(JSON.stringify({ error: "retryable failure" })),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        parseUsage: parseOpenAIChatUsage,
        body: textStream(
          JSON.stringify({
            id: `resp-${connection.connectionId}`,
            model,
            choices: [{ index: 0, message: { role: "assistant", content: `ok-${connection.connectionId}` } }],
            usage: { prompt_tokens: 1000, completion_tokens: 0 },
          }),
        ),
      };
    },
  };
}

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

function startMockOpenAi(
  hits: string[],
  replyText: string,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    url: string;
    port: number;
    close(): Promise<void>;
  }>();
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: replyText } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      reject(new Error("expected tcp address"));
      return;
    }
    resolve({
      url: `http://127.0.0.1:${addr.port}`,
      port: addr.port,
      close() {
        const { promise: closed, resolve: done } = Promise.withResolvers<void>();
        server.closeAllConnections();
        server.close(() => done());
        return closed;
      },
    });
  });
  server.on("error", reject);
  return promise;
}
