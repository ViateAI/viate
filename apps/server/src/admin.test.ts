import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { redactSource, type ListedPlugin } from "@viateai/plugin-manager";
import type { ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
import { seedTestAdmin, testAdminAccount } from "./test-support.js";
import { AdminStore, type RequestLogRecord } from "./store.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

describe("admin API", () => {
  let dataDir = "";
  let store: AdminStore;
  let plugins: FakePlugins;
  let app: App;
  let beforeOAuthExchange: (() => void) | undefined;

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "viate-admin-"));
    store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    plugins = new FakePlugins();
    const provider = testProvider();
    const oauthFixture: ProviderHandler = {
      id: "oauth-fixture",
      startOAuth: provider.startOAuth,
      async exchangeOAuth(input) {
        const result = await provider.exchangeOAuth!(input);
        beforeOAuthExchange?.();
        return result;
      },
    };
    app = await buildApp({
      logger: false,
      pluginManager: plugins,
      store,
      pluginFailures: [{ name: "@viate/broken", error: "register exploded" }],
      providers: [provider, oauthFixture],
    });
  });

  after(async () => {
    await app.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("rejects unauthenticated management reads and mutations", async () => {
    const listed = await app.inject({ method: "GET", url: "/api/admin/plugins" });
    assert.equal(listed.statusCode, 401);

    const install = await app.inject({
      method: "POST",
      url: "/api/admin/plugins/install",
      headers: originHeaders(),
      payload: { source: "./plugin.tgz" },
    });
    assert.equal(install.statusCode, 401);
  });

  it("rejects cross-origin login and rejects incorrect credentials", async () => {
    const cross = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: HOST, origin: "http://evil.example" },
      payload: testAdminAccount,
    });
    assert.equal(cross.statusCode, 403);

    const wrong = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: originHeaders(),
      payload: { email: testAdminAccount.email, password: "nope" },
    });
    assert.equal(wrong.statusCode, 401);
  });

  it("issues a session, rejects CSRF-less mutations, and revokes on logout", async () => {
    const session = await login(app, "correct-horse");

    const noCsrf = await app.inject({
      method: "POST",
      url: "/api/admin/plugins/install",
      headers: {
        ...originHeaders(),
        cookie: session.cookie,
      },
      payload: { source: "./plugin.tgz" },
    });
    assert.equal(noCsrf.statusCode, 403);

    const badOrigin = await app.inject({
      method: "POST",
      url: "/api/admin/plugins/install",
      headers: {
        host: HOST,
        origin: "http://evil.example",
        cookie: session.cookie,
        "x-viate-csrf": session.csrf,
      },
      payload: { source: "./plugin.tgz" },
    });
    assert.equal(badOrigin.statusCode, 403);

    const ok = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: session.cookie },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().canAdmin, true);
    assert.equal(ok.json().user.email, testAdminAccount.email);

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        ...originHeaders(),
        cookie: session.cookie,
        "x-viate-csrf": session.csrf,
      },
    });
    assert.equal(logout.statusCode, 200);

    const after = await app.inject({
      method: "GET",
      url: "/api/admin/plugins",
      headers: { cookie: session.cookie },
    });
    assert.equal(after.statusCode, 401);
  });

  it("records successful and failed plugin operations without raw installer secrets", async () => {
    const session = await login(app, "correct-horse");
    plugins.plugins = [
      {
        name: "@viate/broken",
        version: "1.0.0",
        source: "https://user:ghp_secret@github.com/org/broken.git?token=abc",
        id: "broken",
        status: "active",
      },
    ];
    plugins.failNext = new Error(
      "pnpm add failed (1): https://user:ghp_secret@github.com/org/plugin.git?token=abc boom",
    );

    const failed = await authed(app, session, {
      method: "POST",
      url: "/api/admin/plugins/install",
      payload: { source: "https://user:ghp_secret@github.com/org/plugin.git?token=abc" },
    });
    assert.equal(failed.statusCode, 200);
    const failedBody = failed.json() as {
      log: { status: string; message: string; source: string; restartRequired: boolean };
      plugins: Array<{ source: string; error: string | null; restartRequired: boolean }>;
    };
    assert.equal(failedBody.log.status, "failure");
    assert.equal(failedBody.log.restartRequired, false);
    assert.doesNotMatch(failedBody.log.message, /ghp_secret|token=abc|user:ghp/);
    assert.equal(failedBody.log.source, "https://github.com/org/plugin.git");
    assert.equal(failedBody.plugins[0]?.error, "register exploded");
    assert.equal(failedBody.plugins[0]?.source, "https://github.com/org/broken.git");

    const installed = await authed(app, session, {
      method: "POST",
      url: "/api/admin/plugins/install",
      payload: { source: "/tmp/official.tgz" },
    });
    assert.equal(installed.statusCode, 200);
    const installedBody = installed.json() as {
      log: { status: string; restartRequired: boolean; message: string };
      plugins: Array<{ name: string; status: string; restartRequired: boolean; source: string }>;
    };
    assert.equal(installedBody.log.status, "success");
    assert.equal(installedBody.log.restartRequired, false);
    assert.match(installedBody.log.message, /applied/);
    assert.doesNotMatch(installedBody.log.message, /restart/);
    assert.equal(installedBody.plugins.at(-1)?.status, "active");
    assert.equal(installedBody.plugins.at(-1)?.restartRequired, false);

    const logs = await authed(app, session, { method: "GET", url: "/api/admin/logs" });
    const logList = logs.json().logs as Array<{ status: string; message: string; source: string | null }>;
    assert.ok(logList.some((entry) => entry.status === "success"));
    assert.ok(logList.some((entry) => entry.status === "failure"));
    for (const entry of logList) {
      assert.doesNotMatch(entry.message, /ghp_secret|token=abc/);
      if (entry.source) {
        assert.doesNotMatch(entry.source, /ghp_secret|token=abc/);
      }
    }
  });

  it("lists request logs and returns payload only on detail", async () => {
    const session = await login(app, "correct-horse");
    store.insertRequestLog(
      {
        id: "req-admin-1",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: 12,
        ttfbMs: 3,
        endpoint: "chat.completions",
        stream: false,
        status: 200,
        outcome: "success",
        requestModel: "demo",
        upstreamModel: "demo",
        providerId: "openai-compatible",
        connectionId: "conn-1",
        apiKeyId: "key-1",
        apiKeyPrefix: "viate_abc",
        attemptCount: 1,
        inputTokens: 4,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        usageSource: "parser",
        error: null,
        payloadPath: null,
        payloadOffset: null,
        payloadTruncated: false,
      },
      [
        {
          seq: 1,
          providerId: "openai-compatible",
          connectionId: "conn-1",
          upstreamModel: "demo",
          status: 200,
          durationMs: 12,
          error: null,
        },
      ],
    );

    const listed = await authed(app, session, { method: "GET", url: "/api/admin/requests" });
    assert.equal(listed.statusCode, 200);
    const rows = listed.json().requests as Array<{ id: string; request?: unknown }>;
    assert.equal(rows[0]?.id, "req-admin-1");
    assert.equal("request" in (rows[0] ?? {}), false);

    const detail = await authed(app, session, { method: "GET", url: "/api/admin/requests/req-admin-1" });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().request.id, "req-admin-1");
    assert.equal(detail.json().attempts[0]?.connectionId, "conn-1");

    const stats = await authed(app, session, { method: "GET", url: "/api/admin/requests/stats?window=1h" });
    assert.equal(stats.statusCode, 200);
    assert.equal(typeof stats.json().stats.qps, "number");
  });

  it("filters request stats, rejects a bad outcome, and keeps list bodies off the page", async () => {
    const session = await login(app, "correct-horse");
    const marker = "payload-marker-should-not-list";
    await mkdir(join(dataDir, "request-logs"), { recursive: true });
    await writeFile(
      join(dataDir, "request-logs", "marker.jsonl"),
      `${JSON.stringify({
        id: "req-http-stream",
        request: { marker },
        response: { status: 200, body: { marker } },
      })}\n`,
    );
    store.insertRequestLog(
      {
        id: "req-http-stream",
        startedAt: "2026-08-01T00:10:00.000Z",
        endedAt: "2026-08-01T00:10:02.000Z",
        durationMs: 2000,
        ttfbMs: 180,
        endpoint: "chat.completions",
        stream: true,
        status: 200,
        outcome: "success",
        requestModel: "http-alpha",
        upstreamModel: "http-alpha",
        providerId: "prov-a",
        connectionId: "conn-a",
        apiKeyId: "key-a",
        apiKeyPrefix: "viate_aaa",
        attemptCount: 1,
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        usageSource: "parser",
        error: null,
        payloadPath: "request-logs/marker.jsonl",
        payloadOffset: 0,
        payloadTruncated: false,
      },
      [],
    );
    store.insertRequestLog(
      {
        id: "req-http-error",
        startedAt: "2026-08-01T00:20:00.000Z",
        endedAt: "2026-08-01T00:20:00.500Z",
        durationMs: 500,
        ttfbMs: null,
        endpoint: "embeddings",
        stream: false,
        status: 502,
        outcome: "upstream_error",
        requestModel: "http-beta",
        upstreamModel: "http-beta",
        providerId: "prov-b",
        connectionId: "conn-b",
        apiKeyId: "key-b",
        apiKeyPrefix: "viate_bbb",
        attemptCount: 1,
        inputTokens: 2,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usageSource: "missing",
        error: "upstream failed",
        payloadPath: null,
        payloadOffset: null,
        payloadTruncated: false,
      },
      [],
    );

    const range = "from=2026-08-01T00:00:00.000Z&to=2026-08-01T01:00:00.000Z";
    const filtered = await authed(app, session, { method: "GET", url: `/api/admin/requests/stats?${range}` });
    assert.equal(filtered.statusCode, 200);
    const stats = filtered.json().stats as {
      from: string;
      to: string;
      requests: number;
      errors: number;
      errorRate: number;
      rpm: number;
      outputTps: number;
      series: Array<{ t: string }>;
      byModel: Array<{ model: string }>;
      byConnection: Array<{ connectionId: string }>;
      qps?: number;
    };
    assert.equal(stats.from, "2026-08-01T00:00:00.000Z");
    assert.equal(stats.to, "2026-08-01T01:00:00.000Z");
    assert.equal(stats.requests, 2);
    assert.equal(stats.errors, 1);
    assert.equal(stats.errorRate, 0.5);
    assert.equal(stats.rpm, 2 / 60);
    assert.equal(stats.outputTps, 4 / (2500 / 1000));
    assert.equal(stats.series[0]?.t, "2026-08-01T00:10:00.000Z");
    assert.equal(stats.byModel.length, 2);
    assert.equal(stats.byConnection.length, 2);
    assert.equal(stats.qps, undefined);

    const narrowed = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}&model=http-alpha`,
    });
    assert.equal(narrowed.json().stats.requests, 1);

    const listed = await authed(app, session, { method: "GET", url: "/api/admin/requests?model=http-alpha" });
    assert.equal(listed.statusCode, 200);
    const body = listed.json() as { requests: Array<Record<string, unknown>>; nextBefore?: string };
    assert.equal(body.requests[0]?.id, "req-http-stream");
    assert.equal("request" in (body.requests[0] ?? {}), false);
    assert.equal("response" in (body.requests[0] ?? {}), false);
    assert.equal(JSON.stringify(body).includes(marker), false);
    assert.equal(body.nextBefore, undefined);

    const detail = await authed(app, session, { method: "GET", url: "/api/admin/requests/req-http-stream" });
    assert.equal(detail.statusCode, 200);
    assert.equal(JSON.stringify(detail.json()).includes(marker), true);

    const bad = await authed(app, session, { method: "GET", url: "/api/admin/requests?outcome=nope" });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error.message, /invalid outcome/);

    const windowed = await authed(app, session, { method: "GET", url: "/api/admin/requests/stats?window=1h" });
    assert.equal(windowed.statusCode, 200);
    assert.equal(typeof windowed.json().stats.qps, "number");
    assert.equal(windowed.json().stats.from, undefined);
  });

  it("matches list bounds after canonicalizing non-millisecond timestamps", async () => {
    const session = await login(app, "correct-horse");
    store.insertRequestLog(
      {
        id: "req-bound-exact",
        startedAt: "2026-08-01T00:00:00.000Z",
        endedAt: "2026-08-01T00:00:00.000Z",
        durationMs: 1,
        ttfbMs: null,
        endpoint: "chat.completions",
        stream: false,
        status: 200,
        outcome: "success",
        requestModel: "bound-model",
        upstreamModel: null,
        providerId: "prov",
        connectionId: "conn",
        apiKeyId: null,
        apiKeyPrefix: null,
        attemptCount: 0,
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usageSource: "missing",
        error: null,
        payloadPath: null,
        payloadOffset: null,
        payloadTruncated: false,
      },
      [],
    );

    const listed = await authed(app, session, {
      method: "GET",
      url: "/api/admin/requests?from=2026-08-01T00:00:00Z&to=2026-08-01T00:00:00Z",
    });
    assert.equal(listed.statusCode, 200);
    const ids = (listed.json().requests as Array<{ id: string }>).map((row) => row.id);
    assert.equal(ids.includes("req-bound-exact"), true);

    const reversed = await authed(app, session, {
      method: "GET",
      url: "/api/admin/requests?from=2026-08-02T00:00:00.000Z&to=2026-08-01T00:00:00.000Z",
    });
    assert.equal(reversed.statusCode, 400);

    const endpoint = await authed(app, session, {
      method: "GET",
      url: "/api/admin/requests?endpoint=not-an-endpoint",
    });
    assert.equal(endpoint.statusCode, 400);
  });

  it("filters requests by user and sums only usage debits for the matched logs", async () => {
    const session = await login(app, "correct-horse");
    const ada = store.createUser({ email: "ada-ledger@example.com", name: "Ada Ledger", password: "password1" });
    const bob = store.createUser({ email: "bob-ledger@example.com", name: "Bob Ledger", password: "password1" });
    store.grantUsd(ada.id, "50.00", "opening grant");
    store.grantUsd(bob.id, "20.00", "opening grant");
    const range = "from=2026-09-15T00:00:00.000Z&to=2026-09-15T02:00:00.000Z";
    insertLog(store, {
      id: "ledger-ada-alpha",
      startedAt: "2026-09-15T00:10:00.000Z",
      userId: ada.id,
      requestModel: "ledger-alpha",
      connectionId: "conn-a",
      providerId: "prov-a",
      apiKeyId: "key-a",
      endpoint: "chat.completions",
      outcome: "success",
      status: 200,
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
    });
    insertLog(store, {
      id: "ledger-ada-beta",
      startedAt: "2026-09-15T00:40:00.000Z",
      userId: ada.id,
      requestModel: "ledger-beta",
      connectionId: "conn-b",
      providerId: "prov-b",
      apiKeyId: "key-b",
      endpoint: "embeddings",
      outcome: "upstream_error",
      status: 502,
      inputTokens: 2,
      outputTokens: 0,
    });
    insertLog(store, {
      id: "ledger-bob",
      startedAt: "2026-09-15T01:00:00.000Z",
      userId: bob.id,
      requestModel: "ledger-alpha",
      connectionId: "conn-a",
      providerId: "prov-a",
      apiKeyId: "key-a",
      endpoint: "chat.completions",
      outcome: "success",
      status: 200,
      inputTokens: 2_000_000,
      outputTokens: 0,
    });
    insertLog(store, {
      id: "ledger-none",
      startedAt: "2026-09-15T01:10:00.000Z",
      userId: null,
      requestModel: "ledger-alpha",
      connectionId: "conn-a",
      providerId: "prov-a",
      apiKeyId: null,
      endpoint: "chat.completions",
      outcome: "aborted",
      status: 499,
      inputTokens: 7,
      outputTokens: 8,
    });
    insertLog(store, {
      id: "ledger-ada-late",
      startedAt: "2026-09-15T03:00:00.000Z",
      userId: ada.id,
      requestModel: "ledger-alpha",
      connectionId: "conn-a",
      providerId: "prov-a",
      apiKeyId: "key-a",
      endpoint: "chat.completions",
      outcome: "success",
      status: 200,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    store.settleUsage({
      userId: ada.id,
      requestId: "ledger-ada-alpha",
      inputTokens: 1000,
      outputTokens: 100,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 15_000_000_000,
    });
    store.settleUsage({
      userId: ada.id,
      requestId: "ledger-ada-beta",
      inputTokens: 0,
      outputTokens: 0,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 15_000_000_000,
    });
    store.settleUsage({
      userId: bob.id,
      requestId: "ledger-bob",
      inputTokens: 2_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 1_000_000_000,
      outputNanoPerMillion: 0,
    });
    store.settleUsage({
      userId: ada.id,
      requestId: "ledger-ada-late",
      inputTokens: 1_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 1_000_000_000,
      outputNanoPerMillion: 0,
    });
    store.settleUsage({
      userId: ada.id,
      requestId: "ledger-orphan",
      inputTokens: 500_000,
      outputTokens: 0,
      inputNanoPerMillion: 1_000_000_000,
      outputNanoPerMillion: 0,
    });
    const raw = new DatabaseSync(join(dataDir, "viate.sqlite"));
    raw
      .prepare(
        `INSERT INTO token_ledger (id, user_id, delta, balance_after, reason, request_id, note, created_at)
         VALUES (?, ?, ?, ?, 'topup', ?, NULL, ?)`,
      )
      .run("ledger-topup-beta", ada.id, 10_000_000_000, 10_000_000_000, "ledger-ada-beta", "2026-09-15T00:40:00.000Z");
    raw.close();

    const all = await authed(app, session, { method: "GET", url: `/api/admin/requests/stats?${range}` });
    assert.equal(all.statusCode, 200);
    const stats = all.json().stats as {
      requests: number;
      errors: number;
      aborted: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      costUsd: string;
      qps?: number;
      series: Array<{ requests: number; inputTokens: number }>;
      byModel: Array<{ model: string; requests: number; inputTokens: number; errors: number }>;
      byConnection: Array<{ connectionId: string; requests: number }>;
    };
    assert.equal(stats.requests, 4);
    assert.equal(stats.errors, 1);
    assert.equal(stats.aborted, 1);
    assert.equal(stats.inputTokens, 2_001_009);
    assert.equal(stats.outputTokens, 108);
    assert.equal(stats.cacheReadTokens, 3);
    assert.equal(stats.cacheWriteTokens, 1);
    assert.equal(stats.costUsd, "2.0045");
    assert.equal(stats.qps, undefined);
    assert.equal(
      stats.series.reduce((sum, row) => sum + row.requests, 0),
      stats.requests,
    );
    assert.equal(
      stats.series.reduce((sum, row) => sum + row.inputTokens, 0),
      stats.inputTokens,
    );
    assert.equal(
      stats.byModel.reduce((sum, row) => sum + row.requests, 0),
      stats.requests,
    );
    assert.equal(stats.byModel.find((row) => row.model === "ledger-alpha")?.requests, 3);
    assert.equal(stats.byModel.find((row) => row.model === "ledger-beta")?.errors, 1);
    assert.equal(
      stats.byConnection.reduce((sum, row) => sum + row.requests, 0),
      stats.requests,
    );

    const adaStats = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}&userId=${encodeURIComponent(ada.id)}`,
    });
    assert.equal(adaStats.json().stats.requests, 2);
    assert.equal(adaStats.json().stats.errors, 1);
    assert.equal(adaStats.json().stats.inputTokens, 1002);
    assert.equal(adaStats.json().stats.outputTokens, 100);
    assert.equal(adaStats.json().stats.costUsd, "0.0045");

    const adaList = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests?${range}&userId=${encodeURIComponent(ada.id)}`,
    });
    assert.deepEqual(
      (adaList.json().requests as Array<{ id: string }>).map((row) => row.id),
      ["ledger-ada-beta", "ledger-ada-alpha"],
    );

    const page = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests?${range}&userId=${encodeURIComponent(ada.id)}&limit=1`,
    });
    const pageBody = page.json() as { requests: Array<{ id: string }>; nextBefore?: string };
    assert.deepEqual(pageBody.requests.map((row) => row.id), ["ledger-ada-beta"]);
    assert.equal(typeof pageBody.nextBefore, "string");
    const older = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests?${range}&userId=${encodeURIComponent(ada.id)}&limit=1&before=${encodeURIComponent(pageBody.nextBefore ?? "")}`,
    });
    assert.deepEqual((older.json().requests as Array<{ id: string }>).map((row) => row.id), ["ledger-ada-alpha"]);

    const openList = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests?${range}`,
    });
    const openIds = (openList.json().requests as Array<{ id: string }>).map((row) => row.id);
    assert.ok(openIds.includes("ledger-none"));
    for (const userId of ["", "  "]) {
      const listed = await authed(app, session, {
        method: "GET",
        url: `/api/admin/requests?${range}&userId=${encodeURIComponent(userId)}`,
      });
      assert.deepEqual((listed.json().requests as Array<{ id: string }>).map((row) => row.id), openIds);
      const counted = await authed(app, session, {
        method: "GET",
        url: `/api/admin/requests/stats?${range}&userId=${encodeURIComponent(userId)}`,
      });
      assert.equal(counted.json().stats.requests, stats.requests);
      assert.equal(counted.json().stats.costUsd, stats.costUsd);
    }

    const narrowed = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}&userId=${encodeURIComponent(ada.id)}&model=ledger-alpha&connectionId=conn-a&keyId=key-a&outcome=success&endpoint=chat.completions`,
    });
    assert.equal(narrowed.json().stats.requests, 1);
    assert.equal(narrowed.json().stats.inputTokens, 1000);
    assert.equal(narrowed.json().stats.outputTokens, 100);
    assert.equal(narrowed.json().stats.costUsd, "0.0045");

    const missed = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}&userId=${encodeURIComponent(ada.id)}&model=ledger-alpha&endpoint=embeddings`,
    });
    assert.equal(missed.json().stats.requests, 0);
    assert.equal(missed.json().stats.inputTokens, 0);
    assert.equal(missed.json().stats.costUsd, "0.00");

    const widened = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?from=2026-09-15T00:00:00.000Z&to=2026-09-15T04:00:00.000Z`,
    });
    assert.equal(widened.json().stats.requests, 5);
    assert.equal(widened.json().stats.costUsd, "3.0045");

    const live = await authed(app, session, { method: "GET", url: "/api/admin/requests/stats?window=1h" });
    assert.equal(live.statusCode, 200);
    assert.equal(typeof live.json().stats.qps, "number");
    assert.equal(live.json().stats.costUsd, undefined);
    assert.equal(live.json().stats.from, undefined);
    for (const userId of ["", "  "]) {
      const blankWindow = await authed(app, session, {
        method: "GET",
        url: `/api/admin/requests/stats?window=1h&userId=${encodeURIComponent(userId)}`,
      });
      assert.equal(blankWindow.statusCode, 200);
      assert.equal(typeof blankWindow.json().stats.qps, "number");
      assert.equal(blankWindow.json().stats.costUsd, undefined);
      assert.equal(blankWindow.json().stats.from, undefined);
    }

    const cara = store.createUser({ email: "cara-ledger@example.com", name: "Cara Ledger", password: "password1" });
    const ned = store.createUser({ email: "ned-ledger@example.com", name: "Ned Ledger", password: "password1" });
    store.grantUsd(cara.id, "1.00", "recent");
    store.grantUsd(ned.id, "2.00", "recent");
    const recentAt = new Date(Date.now() - 60_000).toISOString();
    insertLog(store, {
      id: "ledger-cara-recent",
      startedAt: recentAt,
      userId: cara.id,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    insertLog(store, {
      id: "ledger-ned-recent",
      startedAt: recentAt,
      userId: ned.id,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    store.settleUsage({
      userId: cara.id,
      requestId: "ledger-cara-recent",
      inputTokens: 1_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 1_000_000_000,
      outputNanoPerMillion: 0,
    });
    store.settleUsage({
      userId: ned.id,
      requestId: "ledger-ned-recent",
      inputTokens: 1_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 2_000_000_000,
      outputNanoPerMillion: 0,
    });

    const caraOnly = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?window=1h&userId=${encodeURIComponent(cara.id)}`,
    });
    assert.equal(caraOnly.json().stats.qps, undefined);
    assert.equal(typeof caraOnly.json().stats.from, "string");
    assert.equal(caraOnly.json().stats.requests, 1);
    assert.equal(caraOnly.json().stats.costUsd, "1.00");

    // userId forces the default 24h range. A user with no logs must be zero
    // even while Cara and Ned have usage in that window. Do not assert that
    // against Ada's fixed September rows; that fails when the clock is that day.
    const quiet = store.createUser({ email: "quiet-ledger@example.com", name: "Quiet Ledger", password: "password1" });
    const quietOnly = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?window=1h&userId=${encodeURIComponent(quiet.id)}`,
    });
    assert.equal(quietOnly.json().stats.qps, undefined);
    assert.equal(typeof quietOnly.json().stats.from, "string");
    assert.equal(quietOnly.json().stats.requests, 0);
    assert.equal(quietOnly.json().stats.costUsd, "0.00");
  });

  it("sums usage debits that overflow a JavaScript number without dropping the stats response", async () => {
    const session = await login(app, "correct-horse");
    const ada = store.createUser({ email: "ada-wide@example.com", name: "Ada Wide", password: "password1" });
    const bob = store.createUser({ email: "bob-wide@example.com", name: "Bob Wide", password: "password1" });
    store.grantUsd(ada.id, "5000000.00", "wide grant");
    store.grantUsd(bob.id, "4007199.254740993", "wide grant");
    const range = "from=2026-09-16T00:00:00.000Z&to=2026-09-16T02:00:00.000Z";
    insertLog(store, {
      id: "wide-ada",
      startedAt: "2026-09-16T00:10:00.000Z",
      userId: ada.id,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    insertLog(store, {
      id: "wide-bob",
      startedAt: "2026-09-16T00:20:00.000Z",
      userId: bob.id,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    store.settleUsage({
      userId: ada.id,
      requestId: "wide-ada",
      inputTokens: 1_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 5_000_000_000_000_000,
      outputNanoPerMillion: 0,
    });
    store.settleUsage({
      userId: bob.id,
      requestId: "wide-bob",
      inputTokens: 1_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 4_007_199_254_740_993,
      outputNanoPerMillion: 0,
    });

    const adaStats = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}&userId=${encodeURIComponent(ada.id)}`,
    });
    assert.equal(adaStats.statusCode, 200);
    assert.equal(adaStats.json().stats.requests, 1);
    assert.equal(adaStats.json().stats.inputTokens, 1_000_000);
    assert.equal(adaStats.json().stats.costUsd, "5000000.00");

    const bobStats = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}&userId=${encodeURIComponent(bob.id)}`,
    });
    assert.equal(bobStats.statusCode, 200);
    assert.equal(bobStats.json().stats.requests, 1);
    assert.equal(bobStats.json().stats.costUsd, "4007199.254740993");

    const combined = await authed(app, session, {
      method: "GET",
      url: `/api/admin/requests/stats?${range}`,
    });
    assert.equal(combined.statusCode, 200);
    assert.equal(combined.json().stats.requests, 2);
    assert.equal(combined.json().stats.inputTokens, 2_000_000);
    assert.equal(combined.json().stats.costUsd, "9007199.254740993");
  });

  it("creates empty connections, delegates credentials, and activates explicitly", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    assert.equal(created.statusCode, 200);
    const connection = created.json().connection as { id: string; hasCredentials: boolean; active: boolean };
    assert.equal(connection.hasCredentials, false);
    assert.equal(connection.active, false);

    const configured = await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${connection.id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "super-secret-key" } },
    });
    assert.equal(configured.statusCode, 200);
    assert.equal(configured.json().connection.hasCredentials, true);
    assert.equal(configured.json().connection.displayLabel, "127.0.0.1:9999");
    assert.equal(JSON.stringify(configured.json()).includes("super-secret-key"), false);

    const activated = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${connection.id}/activate`,
    });
    assert.equal(activated.statusCode, 200);
    assert.equal(activated.json().connection.active, true);

    const listed = await authed(app, session, { method: "GET", url: "/api/admin/connections" });
    assert.equal(listed.json().connections[0].hasCredentials, true);
    assert.equal(JSON.stringify(listed.json()).includes("super-secret-key"), false);
  });

  it("activates a connection from a browser empty POST", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });
    const activated = await app.inject({
      method: "POST",
      url: `/api/admin/connections/${id}/activate`,
      headers: {
        ...originHeaders(),
        cookie: session.cookie,
        "x-viate-csrf": session.csrf,
        "content-type": "text/plain;charset=UTF-8",
        "content-length": "0",
      },
    });
    assert.equal(activated.statusCode, 200);
    assert.equal(activated.json().connection.active, true);
  });

  it("returns loaded handler metadata and preserves orphan connections", async () => {
    const session = await login(app, "correct-horse");
    plugins.plugins = [{
      name: "@viateai/plugin-openai-compatible",
      version: "1.0.0",
      source: "npm:@viateai/plugin-openai-compatible",
      id: "openai-compatible",
      status: "active",
    }];
    const listed = await authed(app, session, { method: "GET", url: "/api/admin/plugins" });
    const plugin = listed.json().plugins[0];
    assert.deepEqual(plugin.capabilities, ["chatCompletions", "listModels", "embeddings", "responses"]);
    assert.equal(plugin.credentialsForm, undefined);
    assert.equal(plugin.hasParseCredentials, undefined);
    assert.equal(plugin.hasOAuth, undefined);
    assert.equal(plugin.authMethods.length, 2);
    const credentials = plugin.authMethods[0];
    assert.equal(credentials.id, "credentials");
    assert.equal(credentials.label, "Credentials");
    assert.equal(credentials.type, "credentials");
    const baseUrl = credentials.fields.find((field: { key: string }) => field.key === "baseUrl");
    assert.equal(baseUrl.placeholder, "https://example.com/v1");
    assert.equal(baseUrl.description, "Upstream base URL");
    const notes = credentials.fields.find((field: { key: string }) => field.key === "notes");
    assert.equal(notes.kind, "textarea");
    assert.equal(notes.rows, 3);
    assert.equal(notes.description, "Optional note");
    assert.equal(notes.placeholder, "note");
    const region = credentials.fields.find((field: { key: string }) => field.key === "region");
    assert.equal(region.kind, "select");
    assert.equal(region.defaultValue, "us");
    assert.deepEqual(region.options, [
      { label: "US", value: "us" },
      { label: "EU", value: "eu" },
    ]);
    assert.deepEqual(plugin.authMethods[1], { id: "oauth", label: "OAuth", type: "oauth" });
    assert.equal(plugin.hasKeepalive, true);
    assert.equal(plugin.hasSubscription, false);
    assert.deepEqual(plugin.advertisedEndpointTypes, ["openai", "openai-response"]);
    assert.equal(plugin.advertisedEndpointTypesOverridden, false);

    const orphan = store.createConnection("uninstalled");
    assert.equal(store.getConnection(orphan.id)?.providerId, "uninstalled");
  });

  it("completes the OAuth callback without an admin cookie", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    const started = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/start`,
    });
    assert.equal(started.statusCode, 200);
    assert.equal(started.json().type, "authorization_url");
    assert.equal(started.json().session, undefined);
    const callbackUrl = new URL(started.json().authorizationUrl as string);
    const state = callbackUrl.searchParams.get("state");
    assert.equal((await app.inject("/api/admin/oauth/callback?state=not-a-transaction")).statusCode, 400);
    const callback = await app.inject({
      method: "GET",
      url: `/api/admin/oauth/callback?state=${encodeURIComponent(state ?? "")}&code=oauth-code`,
    });
    assert.equal(callback.statusCode, 302);
    assert.equal(callback.headers.location, "/admin/");
    assert.equal(store.getConnection(id)?.displayLabel, "oauth.example");
    assert.deepEqual(store.getCredentials(id), { token: "oauth-code" });
    assert.equal((await app.inject(callbackUrl.pathname + callbackUrl.search)).statusCode, 400);

    const named = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible", displayLabel: "custom-oauth" },
    });
    const namedId = named.json().connection.id as string;
    const namedStart = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${namedId}/oauth/start`,
    });
    const namedState = new URL(namedStart.json().authorizationUrl as string).searchParams.get("state");
    const namedCallback = await app.inject({
      method: "GET",
      url: `/api/admin/oauth/callback?state=${encodeURIComponent(namedState ?? "")}&code=named-code`,
    });
    assert.equal(namedCallback.statusCode, 302);
    assert.equal(store.getConnection(namedId)?.displayLabel, "custom-oauth");
    assert.deepEqual(store.getCredentials(namedId), { token: "named-code" });
  });

  for (const transition of ["revoke", "disable before callback", "disable during exchange"] as const) {
    it(`preserves connection credentials when the Provider OAuth initiator loses access: ${transition}`, async () => {
      const account = { email: `${crypto.randomUUID()}@example.test`, password: "fixture-password" };
      const operator = store.createUser({ ...account, name: "OAuth operator" });
      const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
      try {
        db.prepare("INSERT INTO admin_grants (user_id) VALUES (?)").run(operator.id);
        const session = await login(app, account.password, account.email);
        const { id } = store.createConnection("oauth-fixture", "existing label");
        store.putCredentials(id, { token: "existing fixture value" });
        const saved = store.getConnection(id);
        const started = await authed(app, session, { method: "POST", url: `/api/admin/connections/${id}/oauth/start` });
        assert.equal(started.statusCode, 200);
        const callback = new URL(started.json().authorizationUrl);
        callback.searchParams.set("code", "fixture-result");
        let providerCalls = 0;
        beforeOAuthExchange = () => {
          providerCalls++;
          if (transition === "disable during exchange") store.updateUser(operator.id, { status: "disabled" });
        };
        if (transition === "revoke") db.prepare("DELETE FROM admin_grants WHERE user_id = ?").run(operator.id);
        if (transition === "disable before callback") store.updateUser(operator.id, { status: "disabled" });

        const response = await app.inject(callback.pathname + callback.search);
        assert.equal(response.statusCode, 403);
        assert.equal(providerCalls, transition === "disable during exchange" ? 1 : 0);
        assert.equal(store.hasActiveAdmin(), true); // The fixture's original operator remains authorized.
        assert.deepEqual(store.getConnection(id), saved);
        assert.deepEqual(store.getCredentials(id), { token: "existing fixture value" });
      } finally {
        beforeOAuthExchange = undefined;
        db.close();
      }
    });
  }

  it("creates credentials atomically and renames without leaving an orphan", async () => {
    const session = await login(app, "correct-horse");
    const before = store.listConnections().map((connection) => connection.id);
    const rejected = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: {
        providerId: "openai-compatible",
        displayLabel: "should-not-exist",
        credentials: { baseUrl: "not-a-url", apiKey: "nope" },
      },
    });
    assert.equal(rejected.statusCode, 400);
    assert.deepEqual(
      store.listConnections().map((connection) => connection.id),
      before,
    );

    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: {
        providerId: "openai-compatible",
        displayLabel: "  named  ",
        credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "super-secret-key" },
      },
    });
    assert.equal(created.statusCode, 200);
    const id = created.json().connection.id as string;
    assert.equal(created.json().connection.displayLabel, "named");
    assert.equal(created.json().connection.hasCredentials, true);
    assert.equal(JSON.stringify(created.json()).includes("super-secret-key"), false);

    const renamed = await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { displayLabel: "renamed" },
    });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().connection.displayLabel, "renamed");
    assert.equal(renamed.json().connection.hasCredentials, true);
    assert.deepEqual(store.getCredentials(id), {
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "super-secret-key",
    });
  });

  it("starts OAuth with input and exchanges a pasted code", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible", displayLabel: "kept" },
    });
    const id = created.json().connection.id as string;
    const missing = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/exchange`,
      payload: { code: "too-soon" },
    });
    assert.equal(missing.statusCode, 400);

    const started = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/start`,
      payload: { input: { flow: "paste", clientId: "client-1" }, displayLabel: " kept-again " },
    });
    assert.equal(started.statusCode, 200);
    assert.equal(started.json().type, "paste_code");
    assert.equal(started.json().session, undefined);
    assert.equal(store.getConnection(id)?.displayLabel, "kept-again");

    const exchanged = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/exchange`,
      payload: { code: "  pasted-code  " },
    });
    assert.equal(exchanged.statusCode, 200);
    assert.equal(exchanged.json().connection.displayLabel, "kept-again");
    assert.equal(exchanged.json().connection.hasCredentials, true);
    assert.deepEqual(store.getCredentials(id), { token: "pasted-code" });

    const unlabeled = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const unlabeledId = unlabeled.json().connection.id as string;
    const unlabeledStart = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${unlabeledId}/oauth/start`,
      payload: { input: { flow: "paste", clientId: "client-1" } },
    });
    assert.equal(unlabeledStart.statusCode, 200);
    const fallback = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${unlabeledId}/oauth/exchange`,
      payload: { code: "fresh-code" },
    });
    assert.equal(fallback.statusCode, 200);
    assert.equal(fallback.json().connection.displayLabel, "oauth.example");

    const failedStart = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/start`,
      payload: { input: { flow: "paste", clientId: "wrong" }, displayLabel: "should-not-stick" },
    });
    assert.notEqual(failedStart.statusCode, 200);
    assert.equal(store.getConnection(id)?.displayLabel, "kept-again");
    assert.equal(store.getConnection(id)?.hasCredentials, true);
  });

  it("deletes an empty connection for unconfigured cleanup and keeps one with credentials", async () => {
    const session = await login(app, "correct-horse");
    const empty = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible", displayLabel: "placeholder" },
    });
    const emptyId = empty.json().connection.id as string;
    const removed = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${emptyId}?unconfigured=1`,
    });
    assert.equal(removed.statusCode, 200);
    assert.equal(store.getConnection(emptyId), null);

    const missing = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${emptyId}?unconfigured=1`,
    });
    assert.equal(missing.statusCode, 200);

    const saved = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: {
        providerId: "openai-compatible",
        credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" },
      },
    });
    const savedId = saved.json().connection.id as string;
    const kept = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${savedId}?unconfigured=1`,
    });
    assert.equal(kept.statusCode, 200);
    assert.equal(store.getConnection(savedId)?.hasCredentials, true);

    const deleted = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${savedId}`,
    });
    assert.equal(deleted.statusCode, 200);
    assert.equal(store.getConnection(savedId), null);
  });

  it("exchanges a pasted loopback callback for a remote browser", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    const started = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/start`,
    });
    const state = new URL(started.json().authorizationUrl as string).searchParams.get("state");
    const denied = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/exchange`,
      payload: { callback: `http://127.0.0.1:38723/callback?state=other&code=oauth-code` },
    });
    assert.equal(denied.statusCode, 400);
    assert.equal(denied.json().error.message, "invalid OAuth state");
    assert.equal(store.getConnection(id)?.hasCredentials, false);

    const exchanged = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/exchange`,
      payload: { callback: `http://127.0.0.1:38723/callback?state=${encodeURIComponent(state ?? "")}&code=oauth-code` },
    });
    assert.equal(exchanged.statusCode, 200);
    assert.equal(exchanged.json().connection.displayLabel, "oauth.example");
    assert.equal(store.getConnection(id)?.displayLabel, "oauth.example");

    const again = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/oauth/exchange`,
      payload: { callback: `http://127.0.0.1:38723/callback?state=${encodeURIComponent(state ?? "")}&code=oauth-code` },
    });
    assert.equal(again.statusCode, 400);
    assert.equal(again.json().error.message, "no pending OAuth flow");
  });

  it("lists client API key prefixes, revokes them, and does not issue keys", async () => {
    const session = await login(app, "correct-horse");
    const user = store.createUser({ email: "codex@example.com", name: "Codex", password: "password1" });
    const created = store.createApiKey("codex", user.id);
    assert.match(created.secret, /^viate_/);

    const listed = await authed(app, session, { method: "GET", url: "/api/admin/api-keys" });
    assert.equal(listed.statusCode, 200);
    const keys = listed.json().apiKeys as Array<{ id: string; prefix: string }>;
    assert.equal(keys.length, 1);
    assert.equal(keys[0]?.id, created.apiKey.id);
    assert.equal(keys[0]?.prefix, created.apiKey.prefix);
    assert.equal(JSON.stringify(listed.json()).includes(created.secret), false);

    const issued = await authed(app, session, {
      method: "POST",
      url: "/api/admin/api-keys",
      payload: { name: "codex" },
    });
    assert.equal(issued.statusCode, 404);

    const revoked = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/api-keys/${created.apiKey.id}`,
    });
    assert.equal(revoked.statusCode, 200);

    const after = await authed(app, session, { method: "GET", url: "/api/admin/api-keys" });
    assert.equal(after.json().apiKeys.length, 0);
  });

  it("lists catalog prices with context tiers and marks overrides", async () => {
    store.replaceModelPrices(
      [
        {
          modelId: "grok-4.7",
          inputNanoPerMillion: 2_000_000_000,
          outputNanoPerMillion: 6_000_000_000,
          cacheReadNanoPerMillion: 500_000_000,
          contextTiers: [
            {
              atTokens: 200000,
              inputNanoPerMillion: 4_000_000_000,
              outputNanoPerMillion: 12_000_000_000,
              cacheReadNanoPerMillion: 1_000_000_000,
            },
          ],
        },
      ],
      "2026-04-01T00:00:00.000Z",
    );
    store.setModelPriceOverride("grok-4.7", "3", "9");
    store.setModelPriceOverride("only-manual", "1.5", "2");
    const session = await login(app, "correct-horse");
    const response = await authed(app, session, { method: "GET", url: "/api/admin/model-prices?limit=100" });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      overrides: unknown[];
      unpriced: unknown[];
      prices: Array<{ modelId: string; overridden: boolean; tiers: unknown[] }>;
    };
    assert.ok(Array.isArray(body.overrides));
    assert.ok(Array.isArray(body.unpriced));
    assert.deepEqual(
      body.prices.map((row) => row.modelId),
      ["grok-4.7", "only-manual"],
    );
    assert.equal(body.prices.some((row) => row.modelId.endsWith("-fast")), false);
    assert.deepEqual(
      body.prices.find((row) => row.modelId === "grok-4.7"),
      {
        modelId: "grok-4.7",
        inputUsdPerMillion: "2.00",
        outputUsdPerMillion: "6.00",
        cacheReadUsdPerMillion: "0.50",
        tiers: [
          {
            atTokens: 200000,
            inputUsdPerMillion: "4.00",
            outputUsdPerMillion: "12.00",
            cacheReadUsdPerMillion: "1.00",
          },
        ],
        overridden: true,
      },
    );
    assert.deepEqual(
      body.prices.find((row) => row.modelId === "only-manual"),
      {
        modelId: "only-manual",
        inputUsdPerMillion: "1.50",
        outputUsdPerMillion: "2.00",
        cacheReadUsdPerMillion: null,
        tiers: [],
        overridden: true,
      },
    );
  });

  it("pages catalog prices and filters by model id substring", async () => {
    for (const row of store.listModelPriceOverrides()) {
      store.deleteModelPriceOverride(row.modelId);
    }
    store.replaceModelPrices(
      [
        { modelId: "alpha-pro", inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 2_000_000_000 },
        { modelId: "beta-pro", inputNanoPerMillion: 3_000_000_000, outputNanoPerMillion: 4_000_000_000 },
        { modelId: "gamma-max", inputNanoPerMillion: 5_000_000_000, outputNanoPerMillion: 6_000_000_000 },
      ],
      "2026-04-02T00:00:00.000Z",
    );
    const session = await login(app, "correct-horse");

    const middle = await authed(app, session, {
      method: "GET",
      url: "/api/admin/model-prices?limit=1&offset=1",
    });
    assert.equal(middle.statusCode, 200);
    const middleBody = middle.json() as {
      prices: Array<{ modelId: string }>;
      pricesTotal: number;
      pricesOffset: number;
      pricesLimit: number;
    };
    assert.equal(middleBody.pricesTotal, 3);
    assert.equal(middleBody.pricesOffset, 1);
    assert.equal(middleBody.pricesLimit, 1);
    assert.deepEqual(
      middleBody.prices.map((row) => row.modelId),
      ["beta-pro"],
    );

    const filtered = await authed(app, session, {
      method: "GET",
      url: "/api/admin/model-prices?q=PRO",
    });
    assert.equal(filtered.statusCode, 200);
    const filteredBody = filtered.json() as {
      prices: Array<{ modelId: string }>;
      pricesTotal: number;
    };
    assert.equal(filteredBody.pricesTotal, 2);
    assert.deepEqual(
      filteredBody.prices.map((row) => row.modelId),
      ["alpha-pro", "beta-pro"],
    );

    const past = await authed(app, session, {
      method: "GET",
      url: "/api/admin/model-prices?offset=9",
    });
    assert.equal(past.statusCode, 200);
    const pastBody = past.json() as { prices: unknown[]; pricesTotal: number; pricesOffset: number };
    assert.deepEqual(pastBody.prices, []);
    assert.equal(pastBody.pricesTotal, 3);
    assert.equal(pastBody.pricesOffset, 9);
  });
});

describe("admin disabled without an explicit account", () => {
  it("returns 503 for management routes", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-admin-off-"));
    const store = await AdminStore.open(dataDir);
    const app = await buildApp({
      logger: false,
      pluginManager: new FakePlugins(),
      store,
    });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/admin/users",
      });
      assert.equal(response.statusCode, 503);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("admin connection models", () => {
  let dataDir = "";
  let store: AdminStore;
  let plugins: FakePlugins;
  let app: App;
  const listed = [
    { id: "gpt-4o", object: "model", owned_by: "openai" },
    { id: "gpt-4o-mini", object: "model" },
  ];

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "viate-admin-models-"));
    store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    plugins = new FakePlugins();
    app = await buildApp({
      logger: false,
      pluginManager: plugins,
      store,
      providers: [testProvider(listed)],
    });
  });

  after(async () => {
    await app.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("syncs, lists, and disables models for a connection", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });

    const empty = await authed(app, session, { method: "GET", url: `/api/admin/connections/${id}/models` });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { connectionId: id, syncedAt: null, models: [] });

    const synced = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models/sync`,
    });
    assert.equal(synced.statusCode, 200);
    const catalog = synced.json() as {
      connectionId: string;
      syncedAt: string;
      models: Array<{ id: string; name: string; enabled: boolean }>;
    };
    assert.equal(catalog.connectionId, id);
    assert.equal(catalog.syncedAt.length > 0, true);
    assert.deepEqual(
      catalog.models.map((model) => ({ id: model.id, name: model.name, enabled: model.enabled })),
      [
        { id: "gpt-4o", name: "gpt-4o", enabled: true },
        { id: "gpt-4o-mini", name: "gpt-4o-mini", enabled: true },
      ],
    );

    const disabled = await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}/models/gpt-4o-mini`,
      payload: { enabled: false },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().models.find((model: { id: string }) => model.id === "gpt-4o-mini")?.enabled, false);

    const listedCatalog = await authed(app, session, { method: "GET", url: `/api/admin/connections/${id}/models` });
    assert.equal(listedCatalog.json().models.find((model: { id: string }) => model.id === "gpt-4o-mini")?.enabled, false);
  });

  it("adds and removes custom models with the same auth as other model routes", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });

    const unauth = await app.inject({
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      headers: originHeaders(),
      payload: { id: "custom-1" },
    });
    assert.equal(unauth.statusCode, 401);

    const noCsrf = await app.inject({
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      headers: { ...originHeaders(), cookie: session.cookie },
      payload: { id: "custom-1" },
    });
    assert.equal(noCsrf.statusCode, 403);

    const badOrigin = await app.inject({
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      headers: {
        host: HOST,
        origin: "http://evil.example",
        cookie: session.cookie,
        "x-viate-csrf": session.csrf,
      },
      payload: { id: "custom-1" },
    });
    assert.equal(badOrigin.statusCode, 403);

    const empty = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "  " },
    });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error.message, "model id is required");

    const missingConnection = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections/missing/models",
      payload: { id: "custom-1" },
    });
    assert.equal(missingConnection.statusCode, 404);

    const missingTypes = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "needs-types" },
    });
    assert.equal(missingTypes.statusCode, 400);
    assert.equal(missingTypes.json().error.message, "endpointTypes is required");

    const emptyTypes = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "needs-types", endpointTypes: [] },
    });
    assert.equal(emptyTypes.statusCode, 400);
    assert.equal(emptyTypes.json().error.message, "endpointTypes is required");

    const unknownTypes = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "needs-types", endpointTypes: ["anthropic"] },
    });
    assert.equal(unknownTypes.statusCode, 400);
    assert.match(unknownTypes.json().error.message, /unsupported endpoint type/);

    const added = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: " grok-voice-transcribe-2.0 ", name: " Voice ", endpointTypes: ["openai-audio", "openai"] },
    });
    assert.equal(added.statusCode, 200);
    const custom = added.json().models.find((model: { id: string }) => model.id === "grok-voice-transcribe-2.0");
    assert.equal(custom?.name, "Voice");
    assert.equal(custom?.enabled, true);
    assert.equal(custom?.custom, true);
    assert.deepEqual(custom?.endpointTypes, ["openai", "openai-audio"]);

    const unnamed = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "plain", endpointTypes: ["openai-response"] },
    });
    assert.equal(unnamed.json().models.find((model: { id: string }) => model.id === "plain")?.name, "plain");

    const duplicate = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "plain", endpointTypes: ["openai-response"] },
    });
    assert.equal(duplicate.statusCode, 409);

    const synced = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models/sync`,
    });
    assert.equal(synced.statusCode, 200);
    assert.equal(synced.json().models.find((model: { id: string }) => model.id === "gpt-4o")?.custom, false);
    assert.equal(synced.json().models.find((model: { id: string }) => model.id === "plain")?.custom, true);
    assert.deepEqual(
      synced.json().models.find((model: { id: string }) => model.id === "plain")?.endpointTypes,
      ["openai-response"],
    );

    const syncedDelete = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/gpt-4o`,
    });
    assert.equal(syncedDelete.statusCode, 400);

    const missingModel = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/missing-model`,
    });
    assert.equal(missingModel.statusCode, 404);

    const unauthDelete = await app.inject({
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/${encodeURIComponent("grok-voice-transcribe-2.0")}`,
      headers: originHeaders(),
    });
    assert.equal(unauthDelete.statusCode, 401);

    const noCsrfDelete = await app.inject({
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/${encodeURIComponent("grok-voice-transcribe-2.0")}`,
      headers: { ...originHeaders(), cookie: session.cookie },
    });
    assert.equal(noCsrfDelete.statusCode, 403);

    const removed = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/${encodeURIComponent("grok-voice-transcribe-2.0")}`,
    });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.json().models.some((model: { id: string }) => model.id === "grok-voice-transcribe-2.0"), false);
    assert.equal(removed.json().models.find((model: { id: string }) => model.id === "plain")?.custom, true);
  });

  it("updates custom endpoint types with the same auth as other model routes", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });
    await authed(app, session, { method: "POST", url: `/api/admin/connections/${id}/models/sync` });
    await authed(app, session, { method: "POST", url: `/api/admin/connections/${id}/activate` });
    await authed(app, session, {
      method: "PUT",
      url: "/api/admin/providers/openai-compatible/advertised-endpoints",
      payload: { advertisedEndpointTypes: ["openai-response"] },
    });
    const added = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models`,
      payload: { id: "grok tts", name: "Grok TTS", endpointTypes: ["openai"] },
    });
    assert.equal(added.statusCode, 200);

    const endpointUrl = `/api/admin/connections/${id}/models/${encodeURIComponent("grok tts")}/endpoints`;
    const unauth = await app.inject({
      method: "PUT",
      url: endpointUrl,
      headers: originHeaders(),
      payload: { endpointTypes: ["openai-audio"] },
    });
    assert.equal(unauth.statusCode, 401);

    const noCsrf = await app.inject({
      method: "PUT",
      url: endpointUrl,
      headers: { ...originHeaders(), cookie: session.cookie },
      payload: { endpointTypes: ["openai-audio"] },
    });
    assert.equal(noCsrf.statusCode, 403);

    const badOrigin = await app.inject({
      method: "PUT",
      url: endpointUrl,
      headers: {
        host: HOST,
        origin: "http://evil.example",
        cookie: session.cookie,
        "x-viate-csrf": session.csrf,
      },
      payload: { endpointTypes: ["openai-audio"] },
    });
    assert.equal(badOrigin.statusCode, 403);

    const missing = await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}/models/${encodeURIComponent("missing model")}/endpoints`,
      payload: { endpointTypes: ["openai-audio"] },
    });
    assert.equal(missing.statusCode, 404);

    const syncedOverride = await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}/models/gpt-4o/endpoints`,
      payload: { endpointTypes: ["openai-embedding"] },
    });
    assert.equal(syncedOverride.statusCode, 200);
    assert.deepEqual(
      syncedOverride.json().models.find((model: { id: string }) => model.id === "gpt-4o")?.endpointTypes,
      ["openai-embedding"],
    );
    assert.deepEqual(
      store.listPublicCatalog().data.find((model) => model.id === "gpt-4o")?.supported_endpoint_types,
      ["openai-embedding"],
    );
    const resynced = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models/sync`,
    });
    assert.equal(resynced.statusCode, 200);
    assert.deepEqual(
      resynced.json().models.find((model: { id: string }) => model.id === "gpt-4o")?.endpointTypes,
      ["openai-embedding"],
    );
    const unauthReset = await app.inject({
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/gpt-4o/endpoints`,
      headers: originHeaders(),
    });
    assert.equal(unauthReset.statusCode, 401);
    const noCsrfReset = await app.inject({
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/gpt-4o/endpoints`,
      headers: { ...originHeaders(), cookie: session.cookie },
    });
    assert.equal(noCsrfReset.statusCode, 403);
    const customReset = await authed(app, session, {
      method: "DELETE",
      url: endpointUrl,
    });
    assert.equal(customReset.statusCode, 400);
    const missingReset = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/${encodeURIComponent("missing model")}/endpoints`,
    });
    assert.equal(missingReset.statusCode, 404);
    const resetSynced = await authed(app, session, {
      method: "DELETE",
      url: `/api/admin/connections/${id}/models/gpt-4o/endpoints`,
    });
    assert.equal(resetSynced.statusCode, 200);
    assert.equal(
      "endpointTypes" in (resetSynced.json().models.find((model: { id: string }) => model.id === "gpt-4o") ?? {}),
      false,
    );
    assert.equal(
      store.getConnectionModels(id).models.find((model) => model.id === "gpt-4o")?.enabled,
      true,
    );

    const empty = await authed(app, session, {
      method: "PUT",
      url: endpointUrl,
      payload: { endpointTypes: [] },
    });
    assert.equal(empty.statusCode, 400);

    const updated = await authed(app, session, {
      method: "PUT",
      url: endpointUrl,
      payload: { endpointTypes: ["openai-audio", "openai-image"] },
    });
    assert.equal(updated.statusCode, 200);
    const custom = updated.json().models.find((model: { id: string }) => model.id === "grok tts");
    assert.equal(custom?.name, "Grok TTS");
    assert.equal(custom?.enabled, true);
    assert.equal(custom?.custom, true);
    assert.deepEqual(custom?.endpointTypes, ["openai-image", "openai-audio"]);
    assert.deepEqual(
      store.listPublicCatalog().data.find((model) => model.id === "grok tts")?.supported_endpoint_types,
      ["openai-image", "openai-audio"],
    );
    assert.deepEqual(
      store.listPublicCatalog().data.find((model) => model.id === "gpt-4o")?.supported_endpoint_types,
      ["openai-response"],
    );
  });

  it("lists published models and reorders contributing providers", async () => {
    const session = await login(app, "correct-horse");
    const openai = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const openaiId = openai.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${openaiId}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });
    await authed(app, session, { method: "POST", url: `/api/admin/connections/${openaiId}/models/sync` });
    await authed(app, session, { method: "POST", url: `/api/admin/connections/${openaiId}/activate` });

    const listed = await authed(app, session, { method: "GET", url: "/api/admin/published-models" });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().models[0]?.publicId, "gpt-4o");
    assert.equal(listed.json().models[0]?.providers[0]?.providerId, "openai-compatible");

    const invalid = await authed(app, session, {
      method: "PUT",
      url: "/api/admin/published-models/gpt-4o/providers",
      payload: { providerIds: ["anthropic"] },
    });
    assert.equal(invalid.statusCode, 400);
  });

  it("rejects sync without credentials or listModels", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    const missing = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models/sync`,
    });
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json().error.message, /no credentials/);
  });

  it("updates advertised endpoint types for a loaded provider", async () => {
    const session = await login(app, "correct-horse");
    plugins.plugins = [{
      name: "@viateai/plugin-openai-compatible",
      version: "1.0.0",
      source: "npm:@viateai/plugin-openai-compatible",
      id: "openai-compatible",
      status: "active",
    }];
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });
    await authed(app, session, { method: "POST", url: `/api/admin/connections/${id}/models/sync` });
    await authed(app, session, { method: "POST", url: `/api/admin/connections/${id}/activate` });

    const updated = await authed(app, session, {
      method: "PUT",
      url: "/api/admin/providers/openai-compatible/advertised-endpoints",
      payload: { advertisedEndpointTypes: ["openai-response"] },
    });
    assert.equal(updated.statusCode, 200);
    assert.deepEqual(updated.json().plugins[0]?.advertisedEndpointTypes, ["openai-response"]);
    assert.equal(updated.json().plugins[0]?.advertisedEndpointTypesOverridden, true);

    const models = await authed(app, session, { method: "GET", url: "/api/admin/published-models" });
    assert.equal(models.statusCode, 200);
    const catalog = store.listPublicCatalog().data[0];
    assert.deepEqual(catalog?.supported_endpoint_types, ["openai-response"]);

    const withAudio = await authed(app, session, {
      method: "PUT",
      url: "/api/admin/providers/openai-compatible/advertised-endpoints",
      payload: { advertisedEndpointTypes: ["openai-audio", "openai"] },
    });
    assert.equal(withAudio.statusCode, 200);
    assert.deepEqual(withAudio.json().plugins[0]?.advertisedEndpointTypes, ["openai", "openai-audio"]);
    assert.deepEqual(store.listPublicCatalog().data[0]?.supported_endpoint_types, ["openai", "openai-audio"]);

    const empty = await authed(app, session, {
      method: "PUT",
      url: "/api/admin/providers/openai-compatible/advertised-endpoints",
      payload: { advertisedEndpointTypes: ["anthropic"] },
    });
    assert.equal(empty.statusCode, 400);
  });

  it("bulk enables and disables connection models", async () => {
    const session = await login(app, "correct-horse");
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "openai-compatible" },
    });
    const id = created.json().connection.id as string;
    await authed(app, session, {
      method: "PUT",
      url: `/api/admin/connections/${id}`,
      payload: { credentials: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "k" } },
    });
    const synced = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${id}/models/sync`,
    });
    assert.equal(synced.statusCode, 200);

    const unauth = await app.inject({
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      headers: originHeaders(),
      payload: { modelIds: ["gpt-4o"], enabled: false },
    });
    assert.equal(unauth.statusCode, 401);

    const missingEnabled = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { modelIds: ["gpt-4o"] },
    });
    assert.equal(missingEnabled.statusCode, 400);
    assert.equal(missingEnabled.json().error.message, "enabled is required");

    const missingIds = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { enabled: false },
    });
    assert.equal(missingIds.statusCode, 400);
    assert.equal(missingIds.json().error.message, "modelIds is required");

    const badIds = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { modelIds: ["gpt-4o", 1], enabled: false },
    });
    assert.equal(badIds.statusCode, 400);
    assert.equal(badIds.json().error.message, "modelIds is required");

    const missingConnection = await authed(app, session, {
      method: "PATCH",
      url: "/api/admin/connections/missing/models",
      payload: { modelIds: ["gpt-4o"], enabled: false },
    });
    assert.equal(missingConnection.statusCode, 404);

    const disabled = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { modelIds: ["gpt-4o", " gpt-4o ", "gpt-4o-mini"], enabled: false },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(
      disabled.json().models.every((model: { enabled: boolean }) => model.enabled === false),
      true,
    );

    const enabledOne = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { modelIds: ["gpt-4o"], enabled: true },
    });
    assert.equal(enabledOne.statusCode, 200);
    assert.equal(enabledOne.json().models.find((model: { id: string }) => model.id === "gpt-4o")?.enabled, true);
    assert.equal(enabledOne.json().models.find((model: { id: string }) => model.id === "gpt-4o-mini")?.enabled, false);

    const missingModel = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { modelIds: ["gpt-4o", "missing"], enabled: false },
    });
    assert.equal(missingModel.statusCode, 404);
    const after = await authed(app, session, { method: "GET", url: `/api/admin/connections/${id}/models` });
    assert.equal(after.json().models.find((model: { id: string }) => model.id === "gpt-4o")?.enabled, true);
    assert.equal(after.json().models.find((model: { id: string }) => model.id === "gpt-4o-mini")?.enabled, false);

    const emptyIds = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/connections/${id}/models`,
      payload: { modelIds: ["  "], enabled: true },
    });
    assert.equal(emptyIds.statusCode, 200);
    assert.equal(emptyIds.json().models.find((model: { id: string }) => model.id === "gpt-4o-mini")?.enabled, false);
  });
});

class FakePlugins implements PluginOperator {
  plugins: ListedPlugin[] = [];
  failNext: Error | null = null;

  async list(): Promise<ListedPlugin[]> {
    return this.plugins.map((plugin) => ({ ...plugin, source: redactSource(plugin.source) }));
  }

  async add(source: string): Promise<ListedPlugin[]> {
    if (source.startsWith("-")) {
      throw new Error('source must not start with "-"');
    }
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    this.plugins = [
      ...this.plugins.filter((plugin) => plugin.name !== "@viate/official"),
      {
        name: "@viate/official",
        version: "1.2.3",
        source: redactSource(source),
        id: "official",
        status: "active",
      },
    ];
    return this.list();
  }

  async update(name: string): Promise<ListedPlugin[]> {
    if (name.startsWith("-")) {
      throw new Error('name must not start with "-"');
    }
    this.plugins = this.plugins.map((plugin) =>
      plugin.name === name ? { ...plugin, status: "active" } : plugin,
    );
    return this.list();
  }

  async remove(name: string): Promise<ListedPlugin[]> {
    if (name.startsWith("-")) {
      throw new Error('name must not start with "-"');
    }
    this.plugins = this.plugins.filter((plugin) => plugin.name !== name);
    return this.list();
  }
}

function testProvider(models?: Array<Record<string, unknown>>): ProviderHandler {
  return {
    id: "openai-compatible",
    credentialsForm: [
      {
        key: "baseUrl",
        label: "Base URL",
        kind: "url",
        required: true,
        placeholder: "https://example.com/v1",
        description: "Upstream base URL",
      },
      { key: "apiKey", label: "API Key", kind: "secret" },
      { key: "notes", label: "Notes", kind: "textarea", rows: 3, description: "Optional note", placeholder: "note" },
      {
        key: "region",
        label: "Region",
        kind: "select",
        defaultValue: "us",
        options: [
          { label: "US", value: "us" },
          { label: "EU", value: "eu" },
        ],
      },
    ],
    normalizeCredentials(input) {
      const credentials = input as { baseUrl: string; apiKey?: string };
      return { credentials, displayLabel: new URL(credentials.baseUrl).host };
    },
    startOAuth(ctx) {
      if (ctx.input?.flow === "paste") {
        if (ctx.input.clientId !== "client-1") {
          return Promise.reject(Object.assign(new Error("oauth start failed"), { statusCode: 400 }));
        }
        return Promise.resolve({
          type: "paste_code" as const,
          session: { verifier: "secret" },
        });
      }
      return Promise.resolve({
        type: "authorization_url",
        authorizationUrl: ctx.callbackUrl,
        session: { verifier: "secret" },
      });
    },
    exchangeOAuth(input) {
      assert.equal((input.session as { verifier: string }).verifier, "secret");
      return Promise.resolve({
        credentials: { token: input.code },
        displayLabel: "oauth.example",
      });
    },
    async keepalive() {
      return { status: "ok" };
    },
    async chatCompletions() {
      return { status: 200, headers: {}, body: null };
    },
    async listModels() {
      return {
        object: "list" as const,
        data: (models ?? []).map((model) => ({
          id: String(model.id),
          object: "model" as const,
          ...(typeof model.name === "string" ? { name: model.name } : {}),
        })),
      };
    },
    async embeddings() {
      return { status: 200, headers: {}, body: null };
    },
    async responses() {
      return { status: 200, headers: {}, body: null };
    },
  };
}

type Session = { cookie: string; csrf: string };

async function login(app: App, password: string, email = testAdminAccount.email): Promise<Session> {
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
  assert.match(cookie, /viate_web=/);
  assert.match(cookies.join("\n"), /HttpOnly/i);
  assert.match(cookies.join("\n"), /SameSite=Strict/i);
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

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

function insertLog(
  store: AdminStore,
  overrides: Partial<RequestLogRecord> & { id: string; startedAt: string },
): void {
  store.insertRequestLog(
    {
      endedAt: overrides.startedAt,
      durationMs: 100,
      ttfbMs: null,
      endpoint: "chat.completions",
      stream: false,
      status: 200,
      outcome: "success",
      requestModel: "demo",
      upstreamModel: "demo",
      providerId: "prov",
      connectionId: "conn",
      apiKeyId: "key",
      apiKeyPrefix: "viate_x",
      attemptCount: 1,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      usageSource: "parser",
      error: null,
      payloadPath: null,
      payloadOffset: null,
      payloadTruncated: false,
      ...overrides,
    },
    [],
  );
}
