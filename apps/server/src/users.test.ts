import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { parseOpenAIChatUsage, type JsonPostRequest, type ProviderConnection, type ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
import { loadConfig } from "./config.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { connectionInflightCount, resetRoutingStateForTests } from "./routing.js";
import { AdminStore, type RequestLogRecord } from "./store.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

describe("password hashing", () => {
  it("uses scrypt parameters and still hashes when the stored secret is missing", () => {
    const stored = hashPassword("password1");
    assert.match(stored, /^scrypt\$16384\$8\$1\$[0-9a-f]+\$[0-9a-f]+$/);
    assert.equal(verifyPassword("password1", stored), true);
    assert.equal(verifyPassword("nope-nope", stored), false);
    assert.equal(verifyPassword("password1", null), false);
    assert.equal(verifyPassword("password1", "not-a-hash"), false);
  });
});

describe("AdminStore users", { concurrency: false }, () => {
  let dataDir = "";
  let store: AdminStore;

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "viate-users-"));
    store = await AdminStore.open(dataDir);
  });

  after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("creates users, hides the password hash, and rejects duplicate emails", () => {
    const created = store.createUser({ email: " Ada@Example.com ", name: " Ada ", password: "password1" });
    assert.equal(created.email, "ada@example.com");
    assert.equal(created.name, "Ada");
    assert.equal(created.status, "active");
    assert.equal(created.balanceUsd, "0.00");
    assert.equal("balanceTokens" in created, false);
    assert.equal(JSON.stringify(store.listUsers()).includes("password"), false);
    assert.equal(JSON.stringify(store.listUsers()).includes("scrypt"), false);
    assert.equal(store.listUsers()[0]?.id, created.id);

    assert.throws(
      () => store.createUser({ email: "ada@example.com", name: "Other", password: "password1" }),
      (error: unknown) => statusCode(error) === 409 && error instanceof Error && /email already exists/.test(error.message),
    );
  });

  it("grants dollars and rejects a zero, exponent, or debit below zero", () => {
    const user = store.createUser({ email: "grant@example.com", name: "Grant", password: "password1" });
    const granted = store.grantUsd(user.id, "10.50", " top up ");
    assert.equal(granted.user.balanceUsd, "10.50");
    assert.equal("balanceTokens" in granted.user, false);
    assert.equal(granted.entry.reason, "grant");
    assert.equal(granted.entry.deltaUsd, "10.50");
    assert.equal(granted.entry.balanceAfterUsd, "10.50");
    assert.equal("delta" in granted.entry, false);
    assert.equal("balanceAfter" in granted.entry, false);
    assert.equal(granted.entry.note, "top up");
    assert.equal(granted.entry.requestId, null);

    const adjusted = store.grantUsd(user.id, "-0.50", "fix");
    assert.equal(adjusted.user.balanceUsd, "10.00");
    assert.equal(adjusted.entry.reason, "adjust");
    assert.equal(adjusted.entry.deltaUsd, "-0.50");

    assert.throws(
      () => store.grantUsd(user.id, "-10.01"),
      (error: unknown) =>
        statusCode(error) === 400 && error instanceof Error && error.message === "balance cannot be negative",
    );
    assert.throws(() => store.grantUsd(user.id, "0"), (error: unknown) => statusCode(error) === 400);
    assert.throws(() => store.grantUsd(user.id, "1e2"), (error: unknown) => statusCode(error) === 400);
    assert.equal(store.getUser(user.id)?.balanceUsd, "10.00");
    assert.equal(store.listLedger(user.id).length, 2);
  });

  it("honors a caller-supplied in-flight limit", () => {
    const user = store.createUser({ email: "cap@example.com", name: "Cap", password: "password1" });
    store.grantUsd(user.id, "1.00");
    store.admitUser(user.id, 1);
    assert.throws(
      () => store.admitUser(user.id, 1),
      (error: unknown) =>
        statusCode(error) === 429 && error instanceof Error && error.message === "too many requests in flight",
    );
    store.settleUsage({
      userId: user.id,
      requestId: "cap-release",
      inputTokens: 0,
      outputTokens: 0,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 0,
    });
    store.admitUser(user.id, 1);
    store.settleUsage({
      userId: user.id,
      requestId: "cap-release-2",
      inputTokens: 0,
      outputTokens: 0,
      inputNanoPerMillion: 0,
      outputNanoPerMillion: 0,
    });
  });

  it("blocks admission at balance 0, at twenty in-flight calls, and when the user is disabled", () => {
    const user = store.createUser({ email: "admit@example.com", name: "Admit", password: "password1" });
    assert.throws(
      () => store.admitUser(user.id),
      (error: unknown) =>
        statusCode(error) === 402 && error instanceof Error && error.message === "insufficient balance",
    );

    store.grantUsd(user.id, "1.00");
    for (let i = 0; i < 20; i += 1) {
      store.admitUser(user.id);
    }
    assert.equal(readInflight(dataDir, user.id), 20);
    assert.throws(
      () => store.admitUser(user.id),
      (error: unknown) =>
        statusCode(error) === 429 && error instanceof Error && error.message === "too many requests in flight",
    );
    store.grantUsd(user.id, "-1.00");
    assert.equal(store.getUser(user.id)?.balanceUsd, "0.00");
    assert.throws(
      () => store.admitUser(user.id),
      (error: unknown) =>
        statusCode(error) === 429 && error instanceof Error && error.message === "too many requests in flight",
    );

    for (let i = 0; i < 20; i += 1) {
      store.settleUsage({
        userId: user.id,
        requestId: `admit-release-${i}`,
        inputTokens: 0,
        outputTokens: 0,
        inputNanoPerMillion: 0,
        outputNanoPerMillion: 0,
      });
    }
    assert.equal(readInflight(dataDir, user.id), 0);

    store.updateUser(user.id, { status: "disabled" });
    assert.throws(
      () => store.admitUser(user.id),
      (error: unknown) => statusCode(error) === 403 && error instanceof Error && error.message === "user disabled",
    );
    assert.throws(() => store.assertUserActive(user.id), (error: unknown) => statusCode(error) === 403);
    store.updateUser(user.id, { status: "active" });
    store.assertUserActive(user.id);
  });

  it("settles the worked example once, releases inflight, and allows a negative balance", () => {
    const user = store.createUser({ email: "settle@example.com", name: "Settle", password: "password1" });
    store.grantUsd(user.id, "1.00");
    store.admitUser(user.id);
    store.settleUsage({
      userId: user.id,
      requestId: "req-once",
      inputTokens: 1000,
      outputTokens: 100,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 15_000_000_000,
    });
    store.settleUsage({
      userId: user.id,
      requestId: "req-once",
      inputTokens: 100,
      outputTokens: 100,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 15_000_000_000,
    });
    assert.equal(readBalanceNano(dataDir, user.id), 1_000_000_000 - 4_500_000);
    assert.equal(store.getUser(user.id)?.balanceUsd, "0.9955");
    assert.equal(readInflight(dataDir, user.id), 0);
    const usage = store.listLedger(user.id).filter((entry) => entry.reason === "usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.deltaUsd, "-0.0045");
    assert.equal(usage[0]?.balanceAfterUsd, "0.9955");
    assert.equal(usage[0]?.requestId, "req-once");

    store.admitUser(user.id);
    store.settleUsage({
      userId: user.id,
      requestId: "req-half",
      inputTokens: 1,
      outputTokens: 0,
      inputNanoPerMillion: 500_000,
      outputNanoPerMillion: 0,
    });
    assert.equal(readBalanceNano(dataDir, user.id), 1_000_000_000 - 4_500_000 - 1);
    assert.equal(readInflight(dataDir, user.id), 0);

    const beforeBad = readBalanceNano(dataDir, user.id);
    store.admitUser(user.id);
    store.settleUsage({
      userId: user.id,
      requestId: "req-bad",
      inputTokens: Number.NaN,
      outputTokens: 1.5,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 15_000_000_000,
    });
    assert.equal(readBalanceNano(dataDir, user.id), beforeBad);
    assert.equal(readInflight(dataDir, user.id), 0);

    store.admitUser(user.id);
    store.settleUsage({
      userId: user.id,
      requestId: "req-negative",
      inputTokens: 1_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 0,
    });
    assert.equal(store.getUser(user.id)?.balanceUsd, "-2.004500001");
    assert.equal(readInflight(dataDir, user.id), 0);
    assert.throws(() => store.admitUser(user.id), (error: unknown) => statusCode(error) === 402);
  });

  it("bills priced cache reads below the input rate and keeps unpriced cache reads inside input", () => {
    const user = store.createUser({ email: "cache@example.com", name: "Cache", password: "password1" });
    store.grantUsd(user.id, "1.00");
    store.admitUser(user.id);
    store.settleUsage({
      userId: user.id,
      requestId: "cache-priced",
      inputTokens: 1000,
      outputTokens: 0,
      cacheReadTokens: 800,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 0,
      cacheReadNanoPerMillion: 300_000_000,
    });
    assert.equal(readBalanceNano(dataDir, user.id), 1_000_000_000 - 840_000);

    store.admitUser(user.id);
    store.settleUsage({
      userId: user.id,
      requestId: "cache-unpriced",
      inputTokens: 1000,
      outputTokens: 0,
      cacheReadTokens: 800,
      inputNanoPerMillion: 3_000_000_000,
      outputNanoPerMillion: 0,
    });
    assert.equal(readBalanceNano(dataDir, user.id), 1_000_000_000 - 840_000 - 3_000_000);
  });

  it("requires a user on a client key and verifies the binding", () => {
    const user = store.createUser({ email: "keys@example.com", name: "Keys", password: "password1" });
    assert.throws(
      () => store.createApiKey("legacy", " "),
      (error: unknown) => statusCode(error) === 400 && error instanceof Error && error.message === "user is required",
    );
    assert.throws(() => store.createApiKey("missing", "no-such-user"), (error: unknown) => statusCode(error) === 404);

    const bound = store.createApiKey("bound", user.id);
    assert.equal(store.verifyApiKey(bound.secret)?.userId, user.id);
    assert.equal(store.listApiKeys(user.id).some((key) => key.id === bound.apiKey.id), true);
  });

  it("clears inflight admissions when the store opens again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-reopen-"));
    const opened = await AdminStore.open(dir);
    try {
      const user = opened.createUser({ email: "crash@example.com", name: "Crash", password: "password1" });
      opened.grantUsd(user.id, "1.00");
      opened.admitUser(user.id);
      assert.equal(readInflight(dir, user.id), 1);
      opened.close();
      const reopened = await AdminStore.open(dir);
      try {
        assert.equal(readInflight(dir, user.id), 0);
        reopened.admitUser(user.id);
        assert.equal(readInflight(dir, user.id), 1);
      } finally {
        reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reserves a hold, rejects a second hold the balance cannot cover, and settles the actual charge", () => {
    const user = store.createUser({ email: "hold@example.com", name: "Hold", password: "password1" });
    store.grantUsd(user.id, "1.00");
    store.admitUser(user.id, 8, { requestId: "hold-1", holdNano: 600_000_000 });
    assert.equal(readBalanceNano(dataDir, user.id), 400_000_000);
    assert.equal(readInflight(dataDir, user.id), 1);
    assert.throws(
      () => store.admitUser(user.id, 8, { requestId: "hold-2", holdNano: 600_000_000 }),
      (error: unknown) =>
        statusCode(error) === 402 && error instanceof Error && error.message === "insufficient balance",
    );
    assert.equal(readBalanceNano(dataDir, user.id), 400_000_000);
    assert.equal(readInflight(dataDir, user.id), 1);
    store.settleUsage({
      userId: user.id,
      requestId: "hold-1",
      inputTokens: 100_000,
      outputTokens: 0,
      inputNanoPerMillion: 1_000_000_000,
      outputNanoPerMillion: 0,
    });
    assert.equal(readBalanceNano(dataDir, user.id), 900_000_000);
    assert.equal(readInflight(dataDir, user.id), 0);
    const usage = store.listLedger(user.id).filter((entry) => entry.reason === "usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.deltaUsd, "-0.10");
    assert.equal(usage[0]?.balanceAfterUsd, "0.90");
    assert.equal(usage[0]?.requestId, "hold-1");
  });

  it("rejects a covered or uncovered hold when in-flight is already full", () => {
    const user = store.createUser({ email: "hold-full@example.com", name: "HoldFull", password: "password1" });
    store.grantUsd(user.id, "1.00");
    store.admitUser(user.id, 1, { requestId: "hold-full", holdNano: 100_000_000 });
    const balance = readBalanceNano(dataDir, user.id);
    assert.equal(balance, 900_000_000);
    assert.throws(
      () => store.admitUser(user.id, 1, { requestId: "hold-full-2", holdNano: 100_000_000 }),
      (error: unknown) =>
        statusCode(error) === 429 && error instanceof Error && error.message === "too many requests in flight",
    );
    assert.equal(readBalanceNano(dataDir, user.id), balance);
    assert.equal(readInflight(dataDir, user.id), 1);
    assert.equal(countHolds(dataDir, user.id), 1);

    assert.throws(
      () => store.admitUser(user.id, 1, { requestId: "hold-full-broke", holdNano: 2_000_000_000 }),
      (error: unknown) =>
        statusCode(error) === 429 && error instanceof Error && error.message === "too many requests in flight",
    );
    assert.equal(readBalanceNano(dataDir, user.id), balance);
    assert.equal(readInflight(dataDir, user.id), 1);
    assert.equal(countHolds(dataDir, user.id), 1);
  });

  it("lets a charge above the hold go negative and then blocks admission", () => {
    const user = store.createUser({ email: "hold-over@example.com", name: "Over", password: "password1" });
    store.grantUsd(user.id, "1.00");
    store.admitUser(user.id, 8, { requestId: "hold-over", holdNano: 100_000_000 });
    assert.equal(readBalanceNano(dataDir, user.id), 900_000_000);
    assert.equal(readInflight(dataDir, user.id), 1);
    store.settleUsage({
      userId: user.id,
      requestId: "hold-over",
      inputTokens: 2_000_000,
      outputTokens: 0,
      inputNanoPerMillion: 1_000_000_000,
      outputNanoPerMillion: 0,
    });
    assert.equal(readBalanceNano(dataDir, user.id), -1_000_000_000);
    assert.equal(readInflight(dataDir, user.id), 0);
    assert.throws(
      () => store.admitUser(user.id),
      (error: unknown) =>
        statusCode(error) === 402 && error instanceof Error && error.message === "insufficient balance",
    );
  });

  it("returns an outstanding hold when the store opens again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-hold-reopen-"));
    const opened = await AdminStore.open(dir);
    try {
      const user = opened.createUser({ email: "hold-crash@example.com", name: "HoldCrash", password: "password1" });
      opened.grantUsd(user.id, "1.00");
      const before = readBalanceNano(dir, user.id);
      opened.admitUser(user.id, 8, { requestId: "hold-crash", holdNano: 600_000_000 });
      assert.equal(readBalanceNano(dir, user.id), before - 600_000_000);
      assert.equal(readInflight(dir, user.id), 1);
      opened.close();
      const reopened = await AdminStore.open(dir);
      try {
        assert.equal(readBalanceNano(dir, user.id), before);
        assert.equal(readInflight(dir, user.id), 0);
        reopened.admitUser(user.id, 8, { requestId: "hold-after", holdNano: 600_000_000 });
        assert.equal(readBalanceNano(dir, user.id), before - 600_000_000);
      } finally {
        reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("adds balance_nano without copying an old token balance", async () => {
    const fresh = new DatabaseSync(join(dataDir, "viate.sqlite"));
    try {
      const names = (fresh.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map((column) => column.name);
      assert.equal(names.includes("balance_nano"), true);
      assert.equal(names.includes("balance_tokens"), false);
    } finally {
      fresh.close();
    }

    const dir = await mkdtemp(join(tmpdir(), "viate-users-legacy-"));
    const legacy = new DatabaseSync(join(dir, "viate.sqlite"));
    const now = new Date().toISOString();
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        balance_tokens INTEGER NOT NULL DEFAULT 0,
        inflight INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO users (
          id, email, name, password_hash, status, balance_tokens, inflight, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', 42, 3, ?, ?)`,
      )
      .run("user-old", "old@example.com", "Old", "hash", now, now);
    legacy.close();
    const opened = await AdminStore.open(dir);
    try {
      assert.equal(opened.getUser("user-old")?.balanceUsd, "0.00");
      const check = new DatabaseSync(join(dir, "viate.sqlite"));
      try {
        const row = check.prepare("SELECT balance_tokens, balance_nano, inflight FROM users WHERE id = ?").get("user-old") as {
          balance_tokens: number | bigint;
          balance_nano: number | bigint;
          inflight: number | bigint;
        };
        assert.equal(Number(row.balance_tokens), 42);
        assert.equal(Number(row.balance_nano), 0);
        assert.equal(Number(row.inflight), 0);
      } finally {
        check.close();
      }
    } finally {
      opened.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("customer admin and portal HTTP", { concurrency: false }, () => {
  let dataDir = "";
  let store: AdminStore;
  let app: App;
  let upstream: TestServer;
  let upstreamCalls = 0;

  before(async () => {
    resetRoutingStateForTests();
    dataDir = await mkdtemp(join(tmpdir(), "viate-users-http-"));
    store = await AdminStore.open(dataDir);
    upstream = await listen((_req, res) => {
      upstreamCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-billed",
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 100 } },
        }),
      );
    });
    enablePublished(store, { baseUrl: upstream.url, apiKey: "env-key" });
    app = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      providers: [billingProvider()],
      store,
      adminPassword: "correct-horse",
      adminEnabled: true,
      modelPrices: demoModelPrices(),
    });
  });

  after(async () => {
    await app.close();
    await upstream.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("requires admin auth for user routes and omits the password hash", async () => {
    const anon = await app.inject({ method: "GET", url: "/api/admin/users" });
    assert.equal(anon.statusCode, 401);

    const session = await loginAdmin(app);
    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/users",
      payload: { email: "ada@example.com", name: "Ada", password: "password1" },
    });
    assert.equal(created.statusCode, 200);
    const user = created.json().user as { id: string; email: string; password_hash?: string };
    assert.equal(user.email, "ada@example.com");
    assert.equal("password_hash" in user, false);

    const zero = await authed(app, session, {
      method: "POST",
      url: `/api/admin/users/${user.id}/balance`,
      payload: { usd: "0" },
    });
    assert.equal(zero.statusCode, 400);
    const exponent = await authed(app, session, {
      method: "POST",
      url: `/api/admin/users/${user.id}/balance`,
      payload: { usd: "1e2" },
    });
    assert.equal(exponent.statusCode, 400);
    const retired = await authed(app, session, {
      method: "POST",
      url: `/api/admin/users/${user.id}/tokens`,
      payload: { delta: 100 },
    });
    assert.equal(retired.statusCode, 404);

    const granted = await authed(app, session, {
      method: "POST",
      url: `/api/admin/users/${user.id}/balance`,
      payload: { usd: "10.50", note: "seed" },
    });
    assert.equal(granted.statusCode, 200);
    assert.equal(granted.json().user.balanceUsd, "10.50");
    assert.equal(granted.json().entry.deltaUsd, "10.50");

    const tooFar = await authed(app, session, {
      method: "POST",
      url: `/api/admin/users/${user.id}/balance`,
      payload: { usd: "-11.00" },
    });
    assert.equal(tooFar.statusCode, 400);
    assert.equal(tooFar.json().error.message, "balance cannot be negative");

    const listed = await authed(app, session, { method: "GET", url: "/api/admin/users" });
    assert.equal(listed.statusCode, 200);
    assert.equal(JSON.stringify(listed.json()).includes("password"), false);

    const ledger = await authed(app, session, { method: "GET", url: `/api/admin/users/${user.id}/ledger` });
    assert.equal(ledger.statusCode, 200);
    assert.equal(ledger.json().ledger.length, 1);
  });

  it("logs a customer in, enforces CSRF, and isolates portal keys", async () => {
    const session = await loginAdmin(app);
    await authed(app, session, {
      method: "POST",
      url: "/api/admin/users",
      payload: { email: "portal-a@example.com", name: "A", password: "password1" },
    });
    await authed(app, session, {
      method: "POST",
      url: "/api/admin/users",
      payload: { email: "portal-b@example.com", name: "B", password: "password1" },
    });

    const wrong = await app.inject({
      method: "POST",
      url: "/api/portal/login",
      headers: originHeaders(),
      payload: { email: "portal-a@example.com", password: "nope-nope" },
    });
    assert.equal(wrong.statusCode, 401);

    const login = await loginPortal(app, "portal-a@example.com", "password1");
    const seen = await app.inject({
      method: "GET",
      url: "/api/portal/session",
      headers: { cookie: login.cookie },
    });
    assert.equal(seen.statusCode, 200);
    assert.equal(seen.json().user.email, "portal-a@example.com");
    assert.equal(seen.json().csrf, login.csrf);

    const noCsrf = await app.inject({
      method: "POST",
      url: "/api/portal/keys",
      headers: { ...originHeaders(), cookie: login.cookie },
      payload: { name: "cli" },
    });
    assert.equal(noCsrf.statusCode, 403);

    const channel = store.createChannel({ name: "Portal", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(seen.json().user.id as string, [channel.id]);
    const created = await portal(app, login, {
      method: "POST",
      url: "/api/portal/keys",
      payload: { name: "cli", channelId: channel.id },
    });
    assert.equal(created.statusCode, 200);
    assert.match(created.json().secret, /^viate_/);
    const keyId = created.json().apiKey.id as string;

    const other = await loginPortal(app, "portal-b@example.com", "password1");
    const foreign = await portal(app, other, { method: "DELETE", url: `/api/portal/keys/${keyId}` });
    assert.equal(foreign.statusCode, 404);
    const otherKeys = await portal(app, other, { method: "GET", url: "/api/portal/keys" });
    assert.equal(otherKeys.json().apiKeys.length, 0);
    const ownKeys = await portal(app, login, { method: "GET", url: "/api/portal/keys" });
    assert.equal(ownKeys.json().apiKeys.length, 1);
    assert.equal(ownKeys.json().apiKeys[0].userId, seen.json().user.id);

    const disabled = await authed(app, session, {
      method: "PATCH",
      url: `/api/admin/users/${seen.json().user.id}`,
      payload: { status: "disabled" },
    });
    assert.equal(disabled.statusCode, 200);
    const blocked = await app.inject({
      method: "POST",
      url: "/api/portal/login",
      headers: originHeaders(),
      payload: { email: "portal-a@example.com", password: "password1" },
    });
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.json().error.message, "user disabled");
    const stale = await portal(app, login, { method: "GET", url: "/api/portal/usage" });
    assert.equal(stale.statusCode, 403);
  });

  it("returns granted channel catalogs with the ratio and without match rules", async () => {
    const user = store.createUser({
      email: "portal-channels@example.com",
      name: "Channels",
      password: "password1",
    });
    const login = await loginPortal(app, "portal-channels@example.com", "password1");
    const granted = store.createChannel({
      name: "Granted",
      ratio: "2",
      rule: { kind: "models", modelIds: ["portal-only"] },
    });
    const hidden = store.createChannel({ name: "Other", ratio: "3", rule: { kind: "all" } });
    store.setUserChannels(user.id, [granted.id]);

    const response = await portal(app, login, { method: "GET", url: "/api/portal/channels" });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      channels: Array<{ id: string; name: string; ratio: string; models: Array<{ id: string; endpoints: string[] }> }>;
    };
    const encoded = JSON.stringify(body);
    assert.equal(body.channels[0]?.ratio, "2");
    assert.equal(encoded.includes("rule"), false);
    assert.equal(encoded.includes("owned_by"), false);
    assert.equal(encoded.includes("children"), false);
    assert.deepEqual(
      body.channels.map((channel) => channel.id),
      [granted.id],
    );
    assert.equal(body.channels.some((channel) => channel.id === hidden.id), false);
    const catalog = store.listChannelCatalog(granted).data;
    assert.deepEqual(
      body.channels[0]?.models.map((model) => model.id),
      catalog.map((model) => model.id),
    );
    assert.deepEqual(
      body.channels[0]?.models.map((model) => model.endpoints),
      catalog.map((model) => model.supported_endpoint_types),
    );
    assert.equal(store.listPublicCatalog().data.some((model) => model.id === "demo"), true);
    assert.equal(body.channels[0]?.models.some((model) => model.id === "demo"), false);
    assert.deepEqual(body.channels[0]?.models, []);
  });

  it("rejects a detached key, bills a bound chat once, and blocks an empty balance", async () => {
    const legacyUser = store.createUser({ email: "legacy-key@example.com", name: "Legacy", password: "password1" });
    const legacy = store.createApiKey("unbound", legacyUser.id);
    const detached = new DatabaseSync(join(dataDir, "viate.sqlite"));
    detached.prepare("UPDATE api_keys SET user_id = NULL WHERE id = ?").run(legacy.apiKey.id);
    detached.close();
    const beforeOpen = upstreamCalls;
    const openChat = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${legacy.secret}` },
      payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(openChat.statusCode, 403);
    assert.equal(openChat.json().error.message, "api key is not bound to a user");
    assert.equal(upstreamCalls, beforeOpen);

    const broke = store.createUser({ email: "broke@example.com", name: "Broke", password: "password1" });
    const brokeKey = store.createApiKey("broke", broke.id).secret;
    const denied = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${brokeKey}` },
      payload: { model: "demo", messages: [] },
    });
    assert.equal(denied.statusCode, 402);
    assert.equal(denied.json().error.type, "viate_error");
    assert.equal(denied.json().error.message, "insufficient balance");
    const models = await app.inject({
      method: "GET",
      url: "/v1/models?unused=1",
      headers: { authorization: `Bearer ${brokeKey}` },
    });
    assert.equal(models.statusCode, 200);
    assert.equal(models.json().object, "list");

    const payer = store.createUser({ email: "payer@example.com", name: "Payer", password: "password1" });
    store.grantUsd(payer.id, "1.00");
    const payerKey = store.createApiKey("payer", payer.id).secret;
    const beforeMissing = upstreamCalls;
    const missing = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${payerKey}` },
      payload: { model: "missing", messages: [] },
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.message, "model price unavailable");
    assert.equal(upstreamCalls, beforeMissing);
    assert.equal(store.getUser(payer.id)?.balanceUsd, "1.00");
    assert.equal(readInflight(dataDir, payer.id), 0);
    const unlisted = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${payerKey}` },
      payload: { model: "unlisted", messages: [] },
    });
    assert.equal(unlisted.statusCode, 404);
    assert.equal(upstreamCalls, beforeMissing);
    assert.equal(readInflight(dataDir, payer.id), 0);
    const billed = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${payerKey}` },
      payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(billed.statusCode, 200);
    await waitForUser(store, payer.id, "0.999975");
    const usageRows = store.listLedger(payer.id).filter((entry) => entry.reason === "usage");
    assert.equal(usageRows.length, 1);
    assert.equal(usageRows[0]?.deltaUsd, "-0.000025");
    const payerLogs = await waitForLogs(
      store,
      (rows) => rows.some((row) => row.userId === payer.id && row.status === 200 && row.inputTokens === 20),
    );
    assert.equal(
      payerLogs.some((row) => row.userId === payer.id && row.outputTokens === 5 && row.inputTokens === 20),
      true,
    );

    store.updateUser(payer.id, { status: "disabled" });
    const disabledChat = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${payerKey}` },
      payload: { model: "demo", messages: [] },
    });
    assert.equal(disabledChat.statusCode, 403);
    assert.equal(disabledChat.json().error.message, "user disabled");
    const disabledModels = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${payerKey}` },
    });
    assert.equal(disabledModels.statusCode, 403);
  });

  it("bills cached prompt tokens at the captured cache-read price", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-cache-read-"));
    const cacheStore = await AdminStore.open(dir);
    const cacheUpstream = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-cache",
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 100, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 80 } },
        }),
      );
    });
    enablePublished(cacheStore, { baseUrl: cacheUpstream.url, apiKey: "env-key" });
    const user = cacheStore.createUser({ email: "cache-http@example.com", name: "Cache", password: "password1" });
    cacheStore.grantUsd(user.id, "1.00");
    const secret = cacheStore.createApiKey("cache", user.id).secret;
    const cacheApp = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      providers: [billingProvider()],
      store: cacheStore,
      adminPassword: "correct-horse",
      adminEnabled: true,
      modelPrices: {
        ready: true,
        lookup(modelId: string) {
          if (modelId !== "demo") {
            return null;
          }
          return {
            inputNanoPerMillion: 2_000_000_000,
            outputNanoPerMillion: 0,
            cacheReadNanoPerMillion: 100_000_000,
          };
        },
      },
    });
    try {
      const billed = await cacheApp.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${secret}` },
        payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(billed.statusCode, 200);
      await waitForUser(cacheStore, user.id, "0.999952");
      assert.equal(readBalanceNano(dir, user.id), 1_000_000_000 - 48_000);
    } finally {
      await cacheApp.close();
      await cacheUpstream.close();
      cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bills every token at the context tier the prompt reaches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-context-tier-"));
    const tierStore = await AdminStore.open(dir);
    const tiers = [
      {
        atTokens: 200000,
        inputNanoPerMillion: 4_000_000_000,
        outputNanoPerMillion: 12_000_000_000,
        cacheReadNanoPerMillion: 1_000_000_000,
      },
    ];
    const tierUpstream = await listen((_req, res) => {
      tiers[0]!.inputNanoPerMillion = 9;
      tiers[0]!.outputNanoPerMillion = 9;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-tier",
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 200000, completion_tokens: 1000 },
        }),
      );
    });
    enablePublished(tierStore, { baseUrl: tierUpstream.url, apiKey: "env-key" });
    const user = tierStore.createUser({ email: "tier-http@example.com", name: "Tier", password: "password1" });
    tierStore.grantUsd(user.id, "1.00");
    const secret = tierStore.createApiKey("tier", user.id).secret;
    const tierApp = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      providers: [billingProvider()],
      store: tierStore,
      adminPassword: "correct-horse",
      adminEnabled: true,
      modelPrices: {
        ready: true,
        lookup(modelId: string) {
          if (modelId !== "demo") {
            return null;
          }
          return {
            inputNanoPerMillion: 2_000_000_000,
            outputNanoPerMillion: 6_000_000_000,
            cacheReadNanoPerMillion: 500_000_000,
            contextTiers: tiers,
          };
        },
      },
    });
    try {
      const billed = await tierApp.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${secret}` },
        payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(billed.statusCode, 200);
      await waitForUser(tierStore, user.id, "0.188");
      assert.equal(readBalanceNano(dir, user.id), 1_000_000_000 - 800_000_000 - 12_000_000);
    } finally {
      await tierApp.close();
      await tierUpstream.close();
      tierStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not reserve inflight for an invalid JSON body or an unknown route", async () => {
    const user = store.createUser({ email: "stuck@example.com", name: "Stuck", password: "password1" });
    store.grantUsd(user.id, "1.00");
    const secret = store.createApiKey("stuck", user.id).secret;
    const chat = {
      method: "POST" as const,
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
    };

    const bad = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      payload: "{",
    });
    assert.ok(bad.statusCode >= 400 && bad.statusCode < 500);
    assert.notEqual(bad.statusCode, 402);
    assert.notEqual(bad.statusCode, 429);
    assert.equal(readInflight(dataDir, user.id), 0);

    const afterBad = await app.inject(chat);
    assert.notEqual(afterBad.statusCode, 402);
    assert.notEqual(afterBad.statusCode, 429);

    await waitForUser(store, user.id, "0.999975");
    assert.equal(readInflight(dataDir, user.id), 0);
    const missing = await app.inject({
      method: "POST",
      url: "/v1/not-a-route",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      payload: { model: "demo" },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(readInflight(dataDir, user.id), 0);

    const afterMissing = await app.inject(chat);
    assert.notEqual(afterMissing.statusCode, 402);
    assert.notEqual(afterMissing.statusCode, 429);
  });

  it("returns 429 when a funded user is already at the in-flight cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-inflight-"));
    const capped = await AdminStore.open(dir);
    let calls = 0;
    const upstream = await listen((_req, res) => {
      calls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-cap", choices: [{ message: { content: "ok" } }] }));
    });
    enablePublished(capped, { baseUrl: upstream.url, apiKey: "env-key" });
    const user = capped.createUser({ email: "inflight@example.com", name: "Inflight", password: "password1" });
    capped.grantUsd(user.id, "1.00");
    capped.admitUser(user.id, 1);
    const balance = readBalanceNano(dir, user.id);
    const secret = capped.createApiKey("inflight", user.id).secret;
    const broke = capped.createUser({ email: "inflight-broke@example.com", name: "Broke", password: "password1" });
    const brokeSecret = capped.createApiKey("broke", broke.id).secret;
    const disabled = capped.createUser({ email: "inflight-off@example.com", name: "Off", password: "password1" });
    capped.grantUsd(disabled.id, "1.00");
    capped.updateUser(disabled.id, { status: "disabled" });
    const disabledSecret = capped.createApiKey("off", disabled.id).secret;
    const cappedApp = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      providers: [billingProvider()],
      store: capped,
      adminPassword: "correct-horse",
      adminEnabled: true,
      modelPrices: demoModelPrices(),
      userMaxInflight: 1,
    });
    await cappedApp.listen({ host: "127.0.0.1", port: 0 });
    try {
      const address = cappedApp.server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected tcp address");
      }
      const url = `http://127.0.0.1:${address.port}/v1/chat/completions`;
      const chat = (key: string) =>
        fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "demo", messages: [{ role: "user", content: "hi" }] }),
        });

      const denied = await chat(secret);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(calls, 0);
      assert.equal(readBalanceNano(dir, user.id), balance);
      assert.equal(readInflight(dir, user.id), 1);
      assert.equal(countHolds(dir, user.id), 0);

      capped.grantUsd(user.id, "-1.00");
      assert.equal(capped.getUser(user.id)?.balanceUsd, "0.00");
      const both = await chat(secret);
      assert.equal(both.status, 429);
      assert.deepEqual(await both.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(readBalanceNano(dir, user.id), 0);
      assert.equal(readInflight(dir, user.id), 1);
      assert.equal(countHolds(dir, user.id), 0);

      const empty = await chat(brokeSecret);
      assert.equal(empty.status, 402);
      assert.deepEqual(await empty.json(), {
        error: { message: "insufficient balance", type: "viate_error" },
      });
      const blocked = await chat(disabledSecret);
      assert.equal(blocked.status, 403);
      assert.deepEqual(await blocked.json(), {
        error: { message: "user disabled", type: "viate_error" },
      });
      assert.equal(calls, 0);

      const logs = await waitForLogs(
        capped,
        (rows) => rows.some((row) => row.userId === user.id && row.status === 429),
      );
      const row = logs.find((entry) => entry.userId === user.id && entry.status === 429);
      assert.equal(row?.outcome, "client_error");
      assert.equal(row?.error, "too many requests in flight");
    } finally {
      await cappedApp.close();
      await upstream.close();
      capped.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("admits 20 in-flight /v1 calls when the user cap is unset and rejects the 21st", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-cap20-"));
    const capped = await AdminStore.open(dir);
    const limits = loadConfig({ VIATE_DATA_DIR: dir });
    assert.equal(limits.userMaxInflight, 20);
    assert.equal(limits.connectionMaxInflight, 8);
    publishDemo(capped);
    const user = capped.createUser({ email: "cap20@example.com", name: "Cap20", password: "password1" });
    capped.grantUsd(user.id, "5.00");
    const secret = capped.createApiKey("cap20", user.id).secret;
    const calls = { n: 0 };
    const cappedApp = await buildApp({
      logger: false,
      providers: [hangingProvider(calls, 200)],
      store: capped,
      modelPrices: demoModelPrices(),
      userMaxInflight: limits.userMaxInflight,
      connectionMaxInflight: 40,
    });
    const controllers: AbortController[] = [];
    const pending: Array<Promise<unknown>> = [];
    try {
      await cappedApp.listen({ host: "127.0.0.1", port: 0 });
      const url = listenUrl(cappedApp, "/v1/chat/completions");
      for (let i = 0; i < 20; i += 1) {
        const controller = new AbortController();
        controllers.push(controller);
        pending.push(postChat(url, secret, controller.signal));
      }
      await waitUntil(() => calls.n >= 20);
      const denied = await postChat(url, secret);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(calls.n, 20);
      assert.equal(readInflight(dir, user.id), 20);
    } finally {
      for (const controller of controllers) {
        controller.abort();
      }
      await Promise.allSettled(pending);
      await stopHungApp(cappedApp, capped, dir, user.id);
    }
  });

  it("shares a published connection across users and refunds a blocked user", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-conn-8-"));
    const capped = await AdminStore.open(dir);
    const limits = loadConfig({ VIATE_DATA_DIR: dir });
    assert.equal(limits.connectionMaxInflight, 8);
    const firstId = publishDemo(capped);
    const secondId = publishDemo(capped);
    const userA = capped.createUser({ email: "conn8-a@example.com", name: "ConnA", password: "password1" });
    const userB = capped.createUser({ email: "conn8-b@example.com", name: "ConnB", password: "password1" });
    capped.grantUsd(userA.id, "5.00");
    capped.grantUsd(userB.id, "5.00");
    const secretA = capped.createApiKey("conn8-a", userA.id).secret;
    const secretB = capped.createApiKey("conn8-b", userB.id).secret;
    const calls = { n: 0 };
    const seen: string[] = [];
    const cappedApp = await buildApp({
      logger: false,
      providers: [hangingProvider(calls, 200, seen)],
      store: capped,
      modelPrices: demoModelPrices(),
      userMaxInflight: 100,
      connectionMaxInflight: limits.connectionMaxInflight,
    });
    const controllers: AbortController[] = [];
    const pending: Array<Promise<unknown>> = [];
    try {
      await cappedApp.listen({ host: "127.0.0.1", port: 0 });
      const url = listenUrl(cappedApp, "/v1/chat/completions");
      for (let i = 0; i < 8; i += 1) {
        const controller = new AbortController();
        controllers.push(controller);
        pending.push(postChat(url, secretA, controller.signal));
      }
      await waitUntil(() => seen.length >= 8 && new Set(seen.slice(0, 8)).size === 1 && readInflight(dir, userA.id) === 8);
      const occupied = seen[0] ?? "";
      const other = occupied === firstId ? secondId : firstId;
      assert.equal(connectionInflightCount(occupied), 8);
      assert.equal(connectionInflightCount(other), 0);
      const controllerB = new AbortController();
      controllers.push(controllerB);
      pending.push(postChat(url, secretB, controllerB.signal));
      await waitUntil(() => seen.length >= 9 && seen[8] === other && readInflight(dir, userB.id) === 1);
      assert.equal(connectionInflightCount(other), 1);
      for (let i = 0; i < 7; i += 1) {
        const controller = new AbortController();
        controllers.push(controller);
        pending.push(postChat(url, secretA, controller.signal));
      }
      await waitUntil(() => connectionInflightCount(other) === 8 && seen.length === 16 && readInflight(dir, userA.id) === 15);
      const balance = readBalanceNano(dir, userB.id);
      const holds = countHolds(dir, userB.id);
      const inflight = readInflight(dir, userB.id);
      const denied = await postChat(url, secretB);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(calls.n, 16);
      assert.equal(seen.length, 16);
      assert.equal(readInflight(dir, userB.id), inflight);
      assert.equal(countHolds(dir, userB.id), holds);
      assert.equal(readBalanceNano(dir, userB.id), balance);
      assert.equal(connectionInflightCount(occupied), 8);
      assert.equal(connectionInflightCount(other), 8);
      const logs = await waitForLogs(
        capped,
        (rows) => rows.some((row) => row.userId === userB.id && row.status === 429),
      );
      const row = logs.find((entry) => entry.userId === userB.id && entry.status === 429);
      assert.equal(row?.outcome, "client_error");
      assert.equal(row?.error, "too many requests in flight");
    } finally {
      for (const controller of controllers) {
        controller.abort();
      }
      await Promise.allSettled(pending);
      cappedApp.server.closeAllConnections();
      await waitUntil(() => readInflight(dir, userA.id) === 0 && readInflight(dir, userB.id) === 0);
      await stopHungApp(cappedApp, capped, dir, userA.id);
    }
  });

  it("keeps a connection slot while a forwarded 503 body is open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-conn-503-"));
    const capped = await AdminStore.open(dir);
    const connectionId = publishDemo(capped);
    const user = capped.createUser({ email: "conn503@example.com", name: "Conn503", password: "password1" });
    capped.grantUsd(user.id, "5.00");
    const secret = capped.createApiKey("conn503", user.id).secret;
    const broke = capped.createUser({ email: "conn503-broke@example.com", name: "Broke", password: "password1" });
    const brokeSecret = capped.createApiKey("broke", broke.id).secret;
    const disabled = capped.createUser({ email: "conn503-off@example.com", name: "Off", password: "password1" });
    capped.grantUsd(disabled.id, "1.00");
    capped.updateUser(disabled.id, { status: "disabled" });
    const disabledSecret = capped.createApiKey("off", disabled.id).secret;
    const calls = { n: 0 };
    const cappedApp = await buildApp({
      logger: false,
      providers: [hangingProvider(calls, 503)],
      store: capped,
      modelPrices: demoModelPrices(),
      userMaxInflight: 20,
      connectionMaxInflight: 1,
    });
    const controller = new AbortController();
    let first: Promise<Response> | undefined;
    try {
      await cappedApp.listen({ host: "127.0.0.1", port: 0 });
      const url = listenUrl(cappedApp, "/v1/chat/completions");
      const empty = await postChat(url, brokeSecret);
      assert.equal(empty.status, 402);
      assert.deepEqual(await empty.json(), {
        error: { message: "insufficient balance", type: "viate_error" },
      });
      const blocked = await postChat(url, disabledSecret);
      assert.equal(blocked.status, 403);
      assert.deepEqual(await blocked.json(), {
        error: { message: "user disabled", type: "viate_error" },
      });
      assert.equal(calls.n, 0);

      let openedStatus = 0;
      first = postChat(url, secret, controller.signal).then((response) => {
        openedStatus = response.status;
        return response;
      });
      await waitUntil(() => calls.n === 1 && connectionInflightCount(connectionId) === 1 && openedStatus === 503);
      const balance = readBalanceNano(dir, user.id);
      assert.equal(readInflight(dir, user.id), 1);
      assert.equal(countHolds(dir, user.id), 1);
      const denied = await postChat(url, secret);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(calls.n, 1);
      assert.equal(connectionInflightCount(connectionId), 1);
      assert.equal(readInflight(dir, user.id), 1);
      assert.equal(countHolds(dir, user.id), 1);
      assert.equal(readBalanceNano(dir, user.id), balance);
      controller.abort();
      await waitUntil(() => connectionInflightCount(connectionId) === 0);
      await waitUntil(() => readInflight(dir, user.id) === 0);
    } finally {
      controller.abort();
      await Promise.allSettled([first]);
      await stopHungApp(cappedApp, capped, dir, user.id);
    }
  });

  it("holds a forwarded 503 slot until the body cancel finishes after the client disconnects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-conn-cancel-"));
    const capped = await AdminStore.open(dir);
    const connectionId = publishDemo(capped);
    const user = capped.createUser({ email: "cancel503@example.com", name: "Cancel", password: "password1" });
    capped.grantUsd(user.id, "5.00");
    const secret = capped.createApiKey("cancel503", user.id).secret;
    const state = { calls: 0, cancels: 0, signalAborts: 0 };
    const { promise: firstCancel, resolve: releaseFirstCancel } = Promise.withResolvers<void>();
    const provider: ProviderHandler = {
      id: "openai-compatible",
      async chatCompletions(request: JsonPostRequest) {
        state.calls += 1;
        const generation = state.calls;
        const signal = request.signal;
        if (signal) {
          const onAbort = () => {
            state.signalAborts += 1;
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{\"error\":\"unavailable\"}"));
            },
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              state.cancels += 1;
              if (generation === 1) {
                return firstCancel;
              }
            },
          }),
        };
      },
    };
    const cappedApp = await buildApp({
      logger: false,
      providers: [provider],
      store: capped,
      modelPrices: demoModelPrices(),
      userMaxInflight: 20,
      connectionMaxInflight: 1,
    });
    const controller = new AbortController();
    let first: Promise<Response> | undefined;
    try {
      await cappedApp.listen({ host: "127.0.0.1", port: 0 });
      const url = listenUrl(cappedApp, "/v1/chat/completions");
      first = postChat(url, secret, controller.signal);
      const response = await first;
      assert.equal(response.status, 503);
      assert.ok(response.body);
      const reader = response.body.getReader();
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      controller.abort();
      await waitUntil(() => state.cancels === 1 && state.signalAborts >= 1 && readInflight(dir, user.id) === 0);
      assert.equal(state.calls, 1);
      assert.equal(connectionInflightCount(connectionId), 1);
      const balance = readBalanceNano(dir, user.id);
      const holds = countHolds(dir, user.id);
      const denied = await postChat(url, secret);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(state.calls, 1);
      assert.equal(connectionInflightCount(connectionId), 1);
      assert.equal(readInflight(dir, user.id), 0);
      assert.equal(countHolds(dir, user.id), holds);
      assert.equal(readBalanceNano(dir, user.id), balance);
      releaseFirstCancel();
      await waitUntil(() => connectionInflightCount(connectionId) === 0);
      const third = await postChat(url, secret);
      assert.equal(third.status, 503);
      assert.equal(state.calls, 2);
      await third.body?.cancel().catch(() => undefined);
      await waitUntil(() => connectionInflightCount(connectionId) === 0 && readInflight(dir, user.id) === 0);
    } finally {
      releaseFirstCancel();
      controller.abort();
      await Promise.allSettled([first]);
      await stopHungApp(cappedApp, capped, dir, user.id);
    }
  });

  it("cancels a failover 503 when the client disconnects before the next handler finishes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-failover-abort-"));
    const capped = await AdminStore.open(dir);
    const firstId = publishDemo(capped);
    const secondId = publishDemo(capped);
    const user = capped.createUser({ email: "failover-abort@example.com", name: "Failover", password: "password1" });
    capped.grantUsd(user.id, "5.00");
    const secret = capped.createApiKey("failover-abort", user.id).secret;
    const state = { aCalls: 0, bCalls: 0, aCancels: 0, bReturned: false };
    const { promise: bRelease, resolve: finishB } = Promise.withResolvers<void>();
    const { promise: aCancelDone, resolve: finishACancel } = Promise.withResolvers<void>();
    const provider: ProviderHandler = {
      id: "openai-compatible",
      async chatCompletions(request: JsonPostRequest, connection: ProviderConnection) {
        if (connection.connectionId === firstId) {
          state.aCalls += 1;
          const generation = state.aCalls;
          return {
            status: 503,
            headers: { "content-type": "application/json" },
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{\"error\":\"unavailable\"}"));
              },
              pull() {
                return new Promise(() => {});
              },
              cancel() {
                state.aCancels += 1;
                if (generation === 1) {
                  return aCancelDone;
                }
              },
            }),
          };
        }
        state.bCalls += 1;
        await bRelease;
        state.bReturned = true;
        if (request.signal?.aborted) {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        return { status: 200, headers: { "content-type": "application/json" }, body: null };
      },
    };
    const cappedApp = await buildApp({
      logger: false,
      providers: [provider],
      store: capped,
      modelPrices: demoModelPrices(),
      userMaxInflight: 20,
      connectionMaxInflight: 1,
    });
    const controller = new AbortController();
    const followedController = new AbortController();
    let first: Promise<Response | undefined> | undefined;
    let followed: Promise<Response> | undefined;
    try {
      await cappedApp.listen({ host: "127.0.0.1", port: 0 });
      const url = listenUrl(cappedApp, "/v1/chat/completions");
      first = postChat(url, secret, controller.signal).catch(() => undefined);
      await waitUntil(
        () =>
          state.aCalls === 1 &&
          state.bCalls === 1 &&
          connectionInflightCount(firstId) === 1 &&
          connectionInflightCount(secondId) === 1,
      );
      const balance = readBalanceNano(dir, user.id);
      const holds = countHolds(dir, user.id);
      controller.abort();
      await waitUntil(() => state.aCancels === 1);
      assert.equal(state.bReturned, false);
      assert.equal(state.bCalls, 1);
      assert.equal(connectionInflightCount(firstId), 1);
      assert.equal(connectionInflightCount(secondId), 1);
      const denied = await postChat(url, secret);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(state.aCalls, 1);
      assert.equal(state.bCalls, 1);
      assert.equal(connectionInflightCount(firstId), 1);
      assert.equal(connectionInflightCount(secondId), 1);
      assert.equal(readInflight(dir, user.id), 1);
      assert.equal(countHolds(dir, user.id), holds);
      assert.equal(readBalanceNano(dir, user.id), balance);
      finishACancel();
      await waitUntil(() => connectionInflightCount(firstId) === 0);
      assert.equal(state.bReturned, false);
      assert.equal(connectionInflightCount(secondId), 1);
      followed = postChat(url, secret, followedController.signal);
      const followedResponse = await followed;
      assert.equal(followedResponse.status, 503);
      assert.equal(state.aCalls, 2);
      assert.equal(state.bCalls, 1);
      assert.equal(state.bReturned, false);
      followedController.abort();
      await waitUntil(() => connectionInflightCount(firstId) === 0);
    } finally {
      finishACancel();
      finishB();
      controller.abort();
      followedController.abort();
      await Promise.allSettled([first, followed]);
      await stopHungApp(cappedApp, capped, dir, user.id);
    }
  });

  it("cancels a buffered video JSON body on client disconnect and holds the slot until cancel finishes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-video-buffer-"));
    const capped = await AdminStore.open(dir);
    const connectionId = publishDemo(capped);
    const user = capped.createUser({ email: "videobuf@example.com", name: "VideoBuf", password: "password1" });
    capped.grantUsd(user.id, "5.00");
    const secret = capped.createApiKey("videobuf", user.id).secret;
    const state = { calls: 0, cancels: 0, signalAborts: 0 };
    const { promise: firstCancel, resolve: releaseFirstCancel } = Promise.withResolvers<void>();
    const provider: ProviderHandler = {
      id: "openai-compatible",
      async videoGenerations(request: JsonPostRequest) {
        state.calls += 1;
        const generation = state.calls;
        const signal = request.signal;
        if (signal) {
          const onAbort = () => {
            state.signalAborts += 1;
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"request_id":"vid-hang"}'));
            },
            cancel() {
              state.cancels += 1;
              if (generation === 1) {
                return firstCancel;
              }
            },
          }),
        };
      },
    };
    const cappedApp = await buildApp({
      logger: false,
      providers: [provider],
      store: capped,
      modelPrices: demoModelPrices(),
      userMaxInflight: 20,
      connectionMaxInflight: 1,
    });
    const controller = new AbortController();
    const thirdController = new AbortController();
    let first: Promise<Response | undefined> | undefined;
    let third: Promise<Response | undefined> | undefined;
    try {
      await cappedApp.listen({ host: "127.0.0.1", port: 0 });
      const url = listenUrl(cappedApp, "/v1/videos/generations");
      first = postVideo(url, secret, controller.signal).catch(() => undefined);
      await waitUntil(() => state.calls === 1 && connectionInflightCount(connectionId) === 1);
      const balance = readBalanceNano(dir, user.id);
      controller.abort();
      await waitUntil(() => state.cancels === 1 && state.signalAborts >= 1);
      assert.equal(state.calls, 1);
      assert.equal(connectionInflightCount(connectionId), 1);
      const denied = await postVideo(url, secret);
      assert.equal(denied.status, 429);
      assert.deepEqual(await denied.json(), {
        error: { message: "too many requests in flight", type: "viate_error" },
      });
      assert.equal(state.calls, 1);
      assert.equal(connectionInflightCount(connectionId), 1);
      assert.equal(readBalanceNano(dir, user.id), balance);
      releaseFirstCancel();
      await waitUntil(() => connectionInflightCount(connectionId) === 0);
      third = postVideo(url, secret, thirdController.signal).catch(() => undefined);
      await waitUntil(() => state.calls === 2);
      assert.equal(state.calls, 2);
    } finally {
      releaseFirstCancel();
      controller.abort();
      thirdController.abort();
      await Promise.allSettled([first, third]);
      await stopHungApp(cappedApp, capped, dir, user.id);
    }
  });

  it("returns 503 when prices are not ready and does not call the provider", async () => {
    let calls = 0;
    const coldUpstream = await listen((_req, res) => {
      calls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const dir = await mkdtemp(join(tmpdir(), "viate-users-cold-"));
    const coldStore = await AdminStore.open(dir);
    enablePublished(coldStore, { baseUrl: coldUpstream.url, apiKey: "env-key" });
    const user = coldStore.createUser({ email: "cold@example.com", name: "Cold", password: "password1" });
    coldStore.grantUsd(user.id, "1.00");
    const secret = coldStore.createApiKey("cold", user.id).secret;
    const coldApp = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      providers: [billingProvider()],
      store: coldStore,
      adminPassword: "correct-horse",
      adminEnabled: true,
      modelPrices: { ready: false, lookup: () => null },
    });
    try {
      const denied = await coldApp.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${secret}` },
        payload: { model: "demo", messages: [] },
      });
      assert.equal(denied.statusCode, 503);
      assert.equal(denied.json().error.message, "model prices unavailable");
      assert.equal(calls, 0);
      assert.equal(coldStore.getUser(user.id)?.balanceUsd, "1.00");
      assert.equal(readInflight(dir, user.id), 0);
    } finally {
      await coldApp.close();
      await coldUpstream.close();
      coldStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a detached key when no price catalog is configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-users-unbound-"));
    const openStore = await AdminStore.open(dir);
    const openUpstream = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-open", choices: [{ message: { content: "ok" } }] }));
    });
    enablePublished(openStore, { baseUrl: openUpstream.url, apiKey: "env-key" });
    const user = openStore.createUser({ email: "plain@example.com", name: "Plain", password: "password1" });
    const created = openStore.createApiKey("plain", user.id);
    const detached = new DatabaseSync(join(dir, "viate.sqlite"));
    detached.prepare("UPDATE api_keys SET user_id = NULL WHERE id = ?").run(created.apiKey.id);
    detached.close();
    const openApp = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      providers: [billingProvider()],
      store: openStore,
      adminPassword: null,
      adminEnabled: false,
    });
    try {
      const response = await openApp.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${created.secret}` },
        payload: { model: "demo", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(response.statusCode, 403);
      assert.equal(response.json().error.message, "api key is not bound to a user");
    } finally {
      await openApp.close();
      await openUpstream.close();
      openStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves the portal without the admin password", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-portal-open-"));
    const openStore = await AdminStore.open(dir);
    openStore.createUser({ email: "open@example.com", name: "Open", password: "password1" });
    const openApp = await buildApp({
      logger: false,
      pluginManager: emptyPlugins(),
      store: openStore,
      adminPassword: null,
      adminEnabled: false,
    });
    try {
      const admin = await openApp.inject({ method: "GET", url: "/api/admin/users" });
      assert.equal(admin.statusCode, 503);
      const login = await loginPortal(openApp, "open@example.com", "password1");
      assert.equal(login.user.email, "open@example.com");
    } finally {
      await openApp.close();
      openStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /v1/user/balance", () => {
  it("returns the key owner's USD wallet and does not charge", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-user-balance-"));
    const store = await AdminStore.open(dataDir);
    const owner = store.createUser({ email: "owner@example.com", name: "Owner", password: "password1" });
    store.grantUsd(owner.id, "10.50");
    const bearerKey = store.createApiKey("bearer", owner.id).secret;
    const headerKey = store.createApiKey("header", owner.id).secret;

    const zero = store.createUser({ email: "zero@example.com", name: "Zero", password: "password1" });
    const zeroKey = store.createApiKey("zero", zero.id).secret;

    const negative = store.createUser({ email: "negative@example.com", name: "Negative", password: "password1" });
    const negativeKey = store.createApiKey("negative", negative.id).secret;
    const negativeNano = -2_004_500_001;
    writeBalanceNano(dataDir, negative.id, negativeNano);

    const disabled = store.createUser({ email: "disabled@example.com", name: "Disabled", password: "password1" });
    const disabledKey = store.createApiKey("disabled", disabled.id).secret;
    store.updateUser(disabled.id, { status: "disabled" });

    const gone = store.createUser({ email: "gone@example.com", name: "Gone", password: "password1" });
    const goneKey = store.createApiKey("gone", gone.id);
    retargetApiKeyUser(dataDir, goneKey.apiKey.id, "missing-user");

    const unboundUser = store.createUser({ email: "unbound@example.com", name: "Unbound", password: "password1" });
    const unbound = store.createApiKey("unbound", unboundUser.id);
    retargetApiKeyUser(dataDir, unbound.apiKey.id, null);

    const app = await buildApp({ logger: false, store });
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const address = app.server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected tcp address");
      }
      const url = `http://127.0.0.1:${address.port}/v1/user/balance`;

      const byBearer = await fetch(url, { headers: { authorization: `Bearer ${bearerKey}` } });
      assert.equal(byBearer.status, 200);
      assert.deepEqual(await byBearer.json(), { balanceUsd: "10.50" });

      const byHeader = await fetch(url, { headers: { "x-api-key": headerKey } });
      assert.equal(byHeader.status, 200);
      assert.deepEqual(await byHeader.json(), { balanceUsd: "10.50" });

      const zeroNano = readBalanceNano(dataDir, zero.id);
      const zeroInflight = readInflight(dataDir, zero.id);
      const zeroResponse = await fetch(url, { headers: { authorization: `Bearer ${zeroKey}` } });
      assert.equal(zeroResponse.status, 200);
      assert.deepEqual(await zeroResponse.json(), { balanceUsd: "0.00" });
      assert.equal(readBalanceNano(dataDir, zero.id), zeroNano);
      assert.equal(readInflight(dataDir, zero.id), zeroInflight);
      assert.equal(zeroNano, 0);
      assert.equal(zeroInflight, 0);

      const negativeBefore = readBalanceNano(dataDir, negative.id);
      const negativeInflight = readInflight(dataDir, negative.id);
      const negativeResponse = await fetch(url, { headers: { authorization: `Bearer ${negativeKey}` } });
      assert.equal(negativeResponse.status, 200);
      assert.deepEqual(await negativeResponse.json(), { balanceUsd: "-2.004500001" });
      assert.equal(readBalanceNano(dataDir, negative.id), negativeBefore);
      assert.equal(readInflight(dataDir, negative.id), negativeInflight);
      assert.equal(negativeBefore, negativeNano);

      const disabledResponse = await fetch(url, { headers: { authorization: `Bearer ${disabledKey}` } });
      assert.equal(disabledResponse.status, 403);
      assert.deepEqual(await disabledResponse.json(), {
        error: { message: "user disabled", type: "viate_error" },
      });

      const missingUser = await fetch(url, { headers: { authorization: `Bearer ${goneKey.secret}` } });
      assert.equal(missingUser.status, 404);
      assert.deepEqual(await missingUser.json(), {
        error: { message: "user not found", type: "viate_error" },
      });

      const unboundResponse = await fetch(url, { headers: { authorization: `Bearer ${unbound.secret}` } });
      assert.equal(unboundResponse.status, 403);
      assert.deepEqual(await unboundResponse.json(), {
        error: { message: "api key is not bound to a user", type: "viate_error" },
      });

      const missing = await fetch(url);
      assert.equal(missing.status, 401);
      assert.deepEqual(await missing.json(), {
        error: { message: "invalid api key", type: "viate_error" },
      });

      const unknown = await fetch(url, { headers: { authorization: "Bearer viate_wrong" } });
      assert.equal(unknown.status, 401);
      assert.deepEqual(await unknown.json(), {
        error: { message: "invalid api key", type: "viate_error" },
      });

      const login = await loginPortal(app, "owner@example.com", "password1");
      const cookie = await fetch(url, { headers: { cookie: login.cookie } });
      assert.equal(cookie.status, 401);
      assert.deepEqual(await cookie.json(), {
        error: { message: "invalid api key", type: "viate_error" },
      });

      assert.equal(store.listRequestLogs().length, 0);
      assert.equal(store.getUser(owner.id)?.balanceUsd, "10.50");
      assert.equal(readInflight(dataDir, owner.id), 0);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

function statusCode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    return Number((error as { statusCode: unknown }).statusCode);
  }
  return undefined;
}

function readInflight(dataDir: string, userId: string): number {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    const row = db.prepare("SELECT inflight FROM users WHERE id = ?").get(userId) as { inflight: number | bigint };
    return Number(row.inflight);
  } finally {
    db.close();
  }
}

function countHolds(dataDir: string, userId: string): number {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM user_balance_holds WHERE user_id = ?").get(userId) as {
      n: number | bigint;
    };
    return Number(row.n);
  } finally {
    db.close();
  }
}

function readBalanceNano(dataDir: string, userId: string): number {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    const row = db.prepare("SELECT balance_nano FROM users WHERE id = ?").get(userId) as {
      balance_nano: number | bigint;
    };
    return Number(row.balance_nano);
  } finally {
    db.close();
  }
}

function writeBalanceNano(dataDir: string, userId: string, balanceNano: number): void {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    db.prepare("UPDATE users SET balance_nano = ? WHERE id = ?").run(balanceNano, userId);
  } finally {
    db.close();
  }
}

function retargetApiKeyUser(dataDir: string, apiKeyId: string, userId: string | null): void {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("UPDATE api_keys SET user_id = ? WHERE id = ?").run(userId, apiKeyId);
  } finally {
    db.close();
  }
}

function demoModelPrices() {
  const rate = { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 1_000_000_000 };
  return {
    ready: true,
    lookup(modelId: string) {
      return modelId === "demo" || modelId === "unlisted" ? rate : null;
    },
  };
}

function emptyPlugins(): PluginOperator {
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

function originHeaders(): Record<string, string> {
  return { host: HOST, origin: ORIGIN };
}

type Session = { cookie: string; csrf: string; user: { id: string; email: string } };

async function loginAdmin(app: App): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/login",
    headers: originHeaders(),
    payload: { password: "correct-horse" },
  });
  assert.equal(response.statusCode, 200);
  return { cookie: cookieHeader(response.headers["set-cookie"]), csrf: response.json().csrf as string, user: { id: "", email: "" } };
}

async function loginPortal(app: App, email: string, password: string): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/portal/login",
    headers: originHeaders(),
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200);
  const cookies = response.headers["set-cookie"];
  const joined = Array.isArray(cookies) ? cookies.join("\n") : String(cookies ?? "");
  assert.match(joined, /viate_user=/);
  assert.match(joined, /HttpOnly/i);
  assert.match(joined, /SameSite=Strict/i);
  return {
    cookie: cookieHeader(cookies),
    csrf: response.json().csrf as string,
    user: response.json().user as { id: string; email: string },
  };
}

function cookieHeader(setCookie: string | string[] | undefined): string {
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return cookies.map((part) => String(part).split(";")[0]).join("; ");
}

async function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "POST" | "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown> },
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

async function portal(
  app: App,
  session: Session,
  options: { method: "GET" | "POST" | "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown> },
) {
  return authed(app, session, options);
}

async function waitForUser(store: AdminStore, userId: string, balanceUsd: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (store.getUser(userId)?.balanceUsd === balanceUsd) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(store.getUser(userId)?.balanceUsd, balanceUsd);
}

async function waitForLogs(
  store: AdminStore,
  ready: (rows: RequestLogRecord[]) => boolean,
): Promise<RequestLogRecord[]> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows = store.listRequestLogs();
    if (ready(rows)) {
      return rows;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return store.listRequestLogs();
}

function enablePublished(store: AdminStore, credentials: { baseUrl: string; apiKey: string }): void {
  const created = store.createConnection("openai-compatible");
  store.putCredentials(created.id, credentials, "primary");
  store.setActive(created.id, true);
  store.replaceConnectionModels(created.id, [{ id: "demo" }]);
}

function publishDemo(store: AdminStore): string {
  const created = store.createConnection("openai-compatible");
  store.putCredentials(created.id, { token: "k" }, "primary");
  store.setActive(created.id, true);
  store.replaceConnectionModels(created.id, [{ id: "demo" }]);
  return created.id;
}

function hangingProvider(calls: { n: number }, status: number, seen?: string[]): ProviderHandler {
  return {
    id: "openai-compatible",
    async chatCompletions(request: JsonPostRequest, connection: ProviderConnection) {
      calls.n += 1;
      if (seen) {
        seen.push(connection.connectionId);
      }
      const signal = request.signal ?? AbortSignal.abort();
      return {
        status,
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{}"));
          },
          pull() {
            const { promise, reject } = Promise.withResolvers<void>();
            const fail = () => reject(signal.reason ?? new Error("aborted"));
            if (signal.aborted) {
              fail();
              return promise;
            }
            signal.addEventListener("abort", fail, { once: true });
            return promise;
          },
        }),
      };
    },
  };
}

function postChat(url: string, secret: string, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "demo", messages: [{ role: "user", content: "hi" }] }),
    signal,
  });
}

function postVideo(url: string, secret: string, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "demo", prompt: "hang" }),
    signal,
  });
}

function listenUrl(app: App, path: string): string {
  const address = app.server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected tcp address");
  }
  return `http://127.0.0.1:${address.port}${path}`;
}

async function waitUntil(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (ready()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(ready(), true);
}

async function stopHungApp(app: App, store: AdminStore, dir: string, userId: string): Promise<void> {
  app.server.closeAllConnections();
  await app.close();
  await waitUntil(() => readInflight(dir, userId) === 0);
  resetRoutingStateForTests();
  store.close();
  await rm(dir, { recursive: true, force: true });
}

function billingProvider(): ProviderHandler {
  return {
    id: "openai-compatible",
    async chatCompletions(request: JsonPostRequest, providerConnection: ProviderConnection) {
      const credentials = providerConnection.credentials as { baseUrl: string; apiKey?: string };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (credentials.apiKey) {
        headers.authorization = `Bearer ${credentials.apiKey}`;
      }
      const upstream = await fetch(`${credentials.baseUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(request.body ?? {}),
        signal: request.signal,
      });
      const contentType = upstream.headers.get("content-type");
      const responseHeaders: Record<string, string> = {};
      if (contentType) {
        responseHeaders["content-type"] = contentType;
      }
      return {
        status: upstream.status,
        headers: responseHeaders,
        body: upstream.body,
        parseUsage: parseOpenAIChatUsage,
      };
    },
  };
}

type TestServer = { url: string; close(): Promise<void> };

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  const { promise, resolve, reject } = Promise.withResolvers<TestServer>();
  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") {
      reject(new Error("expected tcp address"));
      return;
    }
    resolve({
      url: `http://127.0.0.1:${address.port}`,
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
