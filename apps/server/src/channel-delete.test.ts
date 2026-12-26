import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { parseOpenAIChatUsage, type ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, type App } from "./app.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore, type RequestLogRecord } from "./store.js";
import { seedTestAdmin, testAdminAccount } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type Fixture = {
  app: App;
  store: AdminStore;
  dataDir: string;
  calls: string[];
};

const open: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  resetRoutingStateForTests();
  const dataDir = await mkdtemp(join(tmpdir(), "viate-channel-delete-"));
  const store = await AdminStore.open(dataDir);
  seedTestAdmin(store);
  const calls: string[] = [];

  const openai = store.createConnection("openai");
  store.putCredentials(openai.id, { token: "test-token" }, "openai");
  store.setActive(openai.id, true);
  store.replaceConnectionModels(openai.id, [{ id: "gpt-4o", name: "GPT-4o" }]);

  const provider: ProviderHandler = {
    id: "openai",
    async chatCompletions(request) {
      const model =
        request.body && typeof request.body === "object" && "model" in request.body
          ? String(request.body.model)
          : "";
      calls.push(`openai:${model}`);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        parseUsage: parseOpenAIChatUsage,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 0 } })),
            );
            controller.close();
          },
        }),
      };
    },
  };

  const app = await buildApp({
    logger: false,
    store,
    pluginManager: emptyPlugins(),
    providers: [provider],
    publicUrl: "https://viate.example",
    modelPrices: {
      ready: true,
      lookup() {
        return { inputNanoPerMillion: 1_000_000_000, outputNanoPerMillion: 0 };
      },
    },
  });

  const fixture = { app, store, dataDir, calls };
  open.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (open.length > 0) {
    const fixture = open.pop()!;
    await fixture.app.close();
    fixture.store.close();
    await rm(fixture.dataDir, { recursive: true, force: true });
  }
});

describe("channel deletion and usage counts", { concurrency: false }, () => {
  it("reports accurate userCount and keyCount on list, create, and update, and returns 404 for missing channel", async () => {
    const { app, store } = await createFixture();
    const admin = await login(app, testAdminAccount.email, testAdminAccount.password);

    const created = await app.inject({
      method: "POST",
      url: "/api/admin/channels",
      headers: csrfHeaders(admin),
      payload: { name: "Alpha", ratio: "0.5", rule: { kind: "all" } },
    });
    assert.equal(created.statusCode, 200);
    const channelId = created.json().channel.id as string;
    assert.equal(created.json().channel.userCount, 0);
    assert.equal(created.json().channel.keyCount, 0);

    const userA = store.createUser({ email: "a@example.com", name: "A", password: "password1" });
    const userB = store.createUser({ email: "b@example.com", name: "B", password: "password1" });
    store.setUserChannels(userA.id, [channelId]);
    store.setUserChannels(userB.id, [channelId]);
    store.createApiKey("key-a", userA.id, channelId);
    // Unbound key must not be counted against Alpha.
    store.createApiKey("key-unbound", userA.id);

    const listed = await app.inject({
      method: "GET",
      url: "/api/admin/channels",
      headers: { cookie: admin.cookie },
    });
    assert.equal(listed.statusCode, 200);
    const alpha = (listed.json().channels as Array<{ id: string; userCount: number; keyCount: number }>).find(
      (item) => item.id === channelId,
    );
    assert.equal(alpha?.userCount, 2);
    assert.equal(alpha?.keyCount, 1);

    const updated = await app.inject({
      method: "PUT",
      url: `/api/admin/channels/${channelId}`,
      headers: csrfHeaders(admin),
      payload: { name: "Alpha Renamed", ratio: "0.8", rule: { kind: "all" } },
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().channel.name, "Alpha Renamed");
    assert.equal(updated.json().channel.userCount, 2);
    assert.equal(updated.json().channel.keyCount, 1);

    const missing = await app.inject({
      method: "DELETE",
      url: "/api/admin/channels/does-not-exist",
      headers: csrfHeaders(admin),
    });
    assert.equal(missing.statusCode, 404);

    // Deleting a non-existent channel must leave existing channels untouched.
    const stillThere = await app.inject({
      method: "GET",
      url: "/api/admin/channels",
      headers: { cookie: admin.cookie },
    });
    assert.equal(stillThere.statusCode, 200);
    assert.equal(stillThere.json().channels.length, 1);
  });

  it("deletes an unused channel cleanly", async () => {
    const { app } = await createFixture();
    const admin = await login(app, testAdminAccount.email, testAdminAccount.password);

    const created = await app.inject({
      method: "POST",
      url: "/api/admin/channels",
      headers: csrfHeaders(admin),
      payload: { name: "Unused", ratio: "1", rule: { kind: "all" } },
    });
    assert.equal(created.statusCode, 200);
    const channelId = created.json().channel.id as string;

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/admin/channels/${channelId}`,
      headers: csrfHeaders(admin),
    });
    assert.equal(deleted.statusCode, 200);
    assert.deepEqual(deleted.json(), { ok: true });

    const listed = await app.inject({
      method: "GET",
      url: "/api/admin/channels",
      headers: { cookie: admin.cookie },
    });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.json().channels, []);
  });

  it("deletes an in-use channel, revokes grants, fails closed for bound keys, and keeps key records and usage history", async () => {
    const { app, store, dataDir, calls } = await createFixture();
    const admin = await login(app, testAdminAccount.email, testAdminAccount.password);

    const created = await app.inject({
      method: "POST",
      url: "/api/admin/channels",
      headers: csrfHeaders(admin),
      payload: { name: "Cheap", ratio: "0.5", rule: { kind: "models", bindings: [{ providerId: "openai", modelId: "gpt-4o" }] } },
    });
    assert.equal(created.statusCode, 200);
    const channelId = created.json().channel.id as string;

    const otherChannel = store.createChannel({ name: "Keep", ratio: "1", rule: { kind: "all" } });
    const customer = store.createUser({ email: "cust@example.com", name: "Cust", password: "password1" });
    store.grantUsd(customer.id, "5");
    store.setUserChannels(customer.id, [channelId, otherChannel.id]);
    const peer = store.createUser({ email: "peer@example.com", name: "Peer", password: "password1" });
    store.setUserChannels(peer.id, [channelId]);

    const clientKey = store.createApiKey("client-key", customer.id, channelId);

    // Create OAuth service client & managed bot key with historical usage.
    const oauthClient = await createOAuthClient(app, admin, [
      "users:read",
      "channels:read",
      "keys:write",
      "usage:read",
    ]);
    const serviceToken = await issueServiceToken(app, oauthClient.clientId, oauthClient.clientSecret, [
      "users:read",
      "channels:read",
      "keys:write",
      "usage:read",
    ]);

    const botKeyRes = await app.inject({
      method: "POST",
      url: `/api/service/users/${customer.id}/keys`,
      headers: { authorization: `Bearer ${serviceToken}` },
      payload: { kind: "bot", name: "bot-key", channelId, externalRef: "bot-1" },
    });
    assert.equal(botKeyRes.statusCode, 200);
    const botKey = botKeyRes.json() as { id: string; key: string; prefix: string };

    const requestId = `req-${crypto.randomUUID()}`;
    store.insertRequestLog(
      makeUsageLog(requestId, botKey.id, botKey.prefix, customer.id, "2026-12-20T01:00:00.000Z"),
      [],
    );
    store.settleUsage({
      userId: customer.id,
      requestId,
      inputTokens: 1000,
      outputTokens: 0,
      inputNanoPerMillion: 500_000_000,
      outputNanoPerMillion: 0,
    });

    // Confirm usage counts include both grants and both keys before deletion.
    const beforeList = await app.inject({
      method: "GET",
      url: "/api/admin/channels",
      headers: { cookie: admin.cookie },
    });
    const cheapBefore = (beforeList.json().channels as Array<{ id: string; userCount: number; keyCount: number }>).find(
      (item) => item.id === channelId,
    );
    assert.equal(cheapBefore?.userCount, 2);
    assert.equal(cheapBefore?.keyCount, 2);

    // Delete in-use channel.
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/admin/channels/${channelId}`,
      headers: csrfHeaders(admin),
    });
    assert.equal(deleted.statusCode, 200);
    assert.deepEqual(deleted.json(), { ok: true });

    // Verify DB state directly: user_channels rows removed, api_keys rows and non-null channel_id preserved.
    const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
    try {
      const remainingGrants = db
        .prepare("SELECT COUNT(*) AS count FROM user_channels WHERE channel_id = ?")
        .get(channelId) as { count: number | bigint };
      assert.equal(Number(remainingGrants.count), 0);

      const keptKeys = db
        .prepare("SELECT id, channel_id FROM api_keys WHERE id IN (?, ?) ORDER BY id")
        .all(clientKey.apiKey.id, botKey.id) as Array<{ id: string; channel_id: string | null }>;
      assert.equal(keptKeys.length, 2);
      for (const row of keptKeys) {
        assert.equal(row.channel_id, channelId);
      }
    } finally {
      db.close();
    }

    // Bound keys must fail closed (403 channel not available) on /v1/models and /v1/chat/completions.
    for (const secret of [clientKey.secret, botKey.key]) {
      const modelsRes = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${secret}` },
      });
      assert.equal(modelsRes.statusCode, 403);
      assert.equal(modelsRes.json().error.message, "channel not available");

      const chatRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${secret}` },
        payload: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(chatRes.statusCode, 403);
      assert.equal(chatRes.json().error.message, "channel not available");
    }
    assert.deepEqual(calls, []);

    // Portal checks: playground fails closed, deleted channel gone from /api/portal/channels,
    // creating a new key on the deleted channel fails 400 unknown channel,
    // retained key stays listed and can be revoked by customer.
    const portal = await login(app, "cust@example.com", "password1");
    const playgroundModels = await app.inject({
      method: "GET",
      url: `/api/portal/playground/models?keyId=${clientKey.apiKey.id}`,
      headers: { cookie: portal.cookie },
    });
    assert.equal(playgroundModels.statusCode, 403);
    assert.equal(playgroundModels.json().error.message, "channel not available");

    const playgroundChat = await app.inject({
      method: "POST",
      url: "/api/portal/playground/chat/completions",
      headers: csrfHeaders(portal),
      payload: { keyId: clientKey.apiKey.id, model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(playgroundChat.statusCode, 403);
    assert.equal(playgroundChat.json().error.message, "channel not available");
    assert.deepEqual(calls, []);

    const portalChannels = await app.inject({
      method: "GET",
      url: "/api/portal/channels",
      headers: { cookie: portal.cookie },
    });
    assert.equal(portalChannels.statusCode, 200);
    assert.deepEqual(
      (portalChannels.json().channels as Array<{ id: string }>).map((item) => item.id),
      [otherChannel.id],
    );

    const recreatePortalKey = await app.inject({
      method: "POST",
      url: "/api/portal/keys",
      headers: csrfHeaders(portal),
      payload: { name: "new-on-deleted", channelId },
    });
    assert.equal(recreatePortalKey.statusCode, 400);
    assert.equal(recreatePortalKey.json().error.message, "unknown channel");

    const portalKeys = await app.inject({
      method: "GET",
      url: "/api/portal/keys",
      headers: { cookie: portal.cookie },
    });
    assert.equal(portalKeys.statusCode, 200);
    const listedPortalKeys = portalKeys.json().apiKeys as Array<{ id: string; channelId: string | null }>;
    assert.equal(listedPortalKeys.find((k) => k.id === clientKey.apiKey.id)?.channelId, channelId);
    assert.equal(listedPortalKeys.find((k) => k.id === botKey.id)?.channelId, channelId);

    // Non-managed key can still be revoked by customer.
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/portal/keys/${clientKey.apiKey.id}`,
      headers: csrfHeaders(portal),
    });
    assert.equal(revokeRes.statusCode, 200);

    // Service API checks: deleted channel excluded, creating bot key on deleted channel fails 400,
    // bot key remains listed and historical usage remains queryable.
    const serviceChannels = await app.inject({
      method: "GET",
      url: `/api/service/users/${customer.id}/channels`,
      headers: { authorization: `Bearer ${serviceToken}` },
    });
    assert.equal(serviceChannels.statusCode, 200);
    assert.deepEqual(
      (serviceChannels.json().channels as Array<{ id: string }>).map((item) => item.id),
      [otherChannel.id],
    );

    const recreateBotKey = await app.inject({
      method: "POST",
      url: `/api/service/users/${customer.id}/keys`,
      headers: { authorization: `Bearer ${serviceToken}` },
      payload: { kind: "bot", name: "bot-2", channelId, externalRef: "bot-2" },
    });
    assert.equal(recreateBotKey.statusCode, 400);
    assert.equal(recreateBotKey.json().error.message, "unknown channel");

    const serviceKeys = await app.inject({
      method: "GET",
      url: "/api/service/keys?kind=bot",
      headers: { authorization: `Bearer ${serviceToken}` },
    });
    assert.equal(serviceKeys.statusCode, 200);
    const listedBotKeys = serviceKeys.json().apiKeys as Array<{ id: string; channelId: string | null }>;
    assert.equal(listedBotKeys.length, 1);
    assert.equal(listedBotKeys[0]?.id, botKey.id);
    assert.equal(listedBotKeys[0]?.channelId, channelId);

    const usageRes = await app.inject({
      method: "GET",
      url: `/api/service/usage?keyIds=${botKey.id}&from=2026-12-20T00:00:00.000Z&to=2026-12-21T00:00:00.000Z&granularity=day`,
      headers: { authorization: `Bearer ${serviceToken}` },
    });
    assert.equal(usageRes.statusCode, 200);
    assert.equal(usageRes.json().buckets.length, 1);
    assert.equal(usageRes.json().buckets[0].keyId, botKey.id);
    assert.equal(usageRes.json().buckets[0].requests, 1);
  });
});

async function login(app: App, email: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: HOST, origin: ORIGIN },
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200);
  const cookie = response.cookies.map((entry) => `${entry.name}=${entry.value}`).join("; ");
  return { cookie, csrf: response.json().csrf as string };
}

function csrfHeaders(session: { cookie: string; csrf: string }) {
  return { host: HOST, origin: ORIGIN, cookie: session.cookie, "x-viate-csrf": session.csrf };
}

async function createOAuthClient(
  app: App,
  admin: { cookie: string; csrf: string },
  scopes: string[],
): Promise<{ clientId: string; clientSecret: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/oauth-clients",
    headers: csrfHeaders(admin),
    payload: { name: "Bot Service", redirectUris: ["https://bot.example/callback"], scopes },
  });
  assert.equal(response.statusCode, 200);
  const json = response.json() as { client: { id: string }; secret: string };
  return { clientId: json.client.id, clientSecret: json.secret };
}

async function issueServiceToken(
  app: App,
  clientId: string,
  clientSecret: string,
  scopes: string[],
): Promise<string> {
  const basic = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64");
  const response = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    payload: new URLSearchParams({
      grant_type: "client_credentials",
      scope: scopes.join(" "),
    }).toString(),
  });
  assert.equal(response.statusCode, 200);
  return response.json().access_token as string;
}

function makeUsageLog(
  id: string,
  apiKeyId: string,
  prefix: string,
  userId: string,
  startedAt: string,
): RequestLogRecord {
  return {
    id,
    startedAt,
    endedAt: startedAt,
    durationMs: 120,
    ttfbMs: 10,
    endpoint: "chat.completions",
    stream: false,
    status: 200,
    outcome: "success",
    requestModel: "gpt-4o",
    upstreamModel: "gpt-4o",
    providerId: "openai",
    connectionId: null,
    apiKeyId,
    apiKeyPrefix: prefix,
    userId,
    attemptCount: 1,
    inputTokens: 1000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usageSource: "parser",
    error: null,
    payloadPath: null,
    payloadOffset: null,
    payloadTruncated: false,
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
