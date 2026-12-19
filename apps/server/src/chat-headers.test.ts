import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import { buildApp } from "./app.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore } from "./store.js";
import { issueClient, zeroModelPrices } from "./test-support.js";

describe("gateway header allowlist passthrough", () => {
  it("forwards session, client identity, and Codex sticky headers over real HTTP while blocking sensitive headers", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-chat-headers-"));
    const store = await AdminStore.open(dataDir);
    const clientSecret = issueClient(store, "headers").secret;
    const created = store.createConnection("demo");
    store.putCredentials(created.id, { token: "upstream" }, "demo");
    store.setActive(created.id, true);
    store.replaceConnectionModels(created.id, [{ id: "demo-model" }]);

    const seen: Array<{ capability: string; headers: Record<string, string> }> = [];
    const provider: ProviderHandler = {
      id: "demo",
      async responses(request) {
        seen.push({ capability: "responses", headers: request.headers });
        return {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            "retry-after": "2",
            "x-codex-turn-state": "upstream-turn-state",
            "set-cookie": "upstream=leak",
            authorization: "Bearer upstream-secret",
            "x-private": "leak",
            "proxy-authenticate": "Basic",
          },
          body: new Response(JSON.stringify({ id: "resp_1" })).body,
        };
      },
      async responsesCompact(request) {
        seen.push({ capability: "responsesCompact", headers: request.headers });
        return {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-codex-turn-state": "compact-turn-state",
            "x-private": "leak",
          },
          body: new Response(JSON.stringify({ id: "cmp_1" })).body,
        };
      },
    };

    const app = await buildApp({
      logger: false,
      modelPrices: zeroModelPrices,
      providers: [provider],
      store,
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const requestHeaders: Record<string, string> = {
        authorization: `Bearer ${clientSecret}`,
        "content-type": "application/json",
        "anthropic-beta": "tools-2024",
        "anthropic-version": "2023-06-01",
        "openai-beta": "assistants=v2",
        "session-id": "thread-1",
        session_id: "thread-1-legacy",
        "x-session-id": "thread-1-x",
        "x-session-affinity": "affinity-1",
        conversation_id: "conv-1",
        "conversation-id": "conv-1-hyphen",
        "thread-id": "thread-1",
        "x-client-request-id": "req-1",
        originator: "codex_exec",
        version: "0.171.0",
        "user-agent": "codex_exec/0.171.0",
        "x-codex-turn-state": "client-turn-state",
        "x-codex-turn-metadata": "{\"turn\":1}",
        "x-codex-window-id": "thread-1:0",
        "x-openai-internal-codex-responses-lite": "true",
        cookie: "viate_admin=secret",
        "x-viate-csrf": "csrf-secret",
        referer: "https://client.example/app",
        origin: "https://client.example",
        "x-forwarded-for": "203.0.113.9",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "proxy.example",
        forwarded: "for=203.0.113.9",
        "x-private": "client-leak",
        constructor: "proto-attempt",
        toString: "proto-attempt",
      };

      const expectedInbound: Record<string, string> = {
        "anthropic-beta": "tools-2024",
        "anthropic-version": "2023-06-01",
        "openai-beta": "assistants=v2",
        "session-id": "thread-1",
        session_id: "thread-1-legacy",
        "x-session-id": "thread-1-x",
        "x-session-affinity": "affinity-1",
        conversation_id: "conv-1",
        "conversation-id": "conv-1-hyphen",
        "thread-id": "thread-1",
        "x-client-request-id": "req-1",
        originator: "codex_exec",
        version: "0.171.0",
        "user-agent": "codex_exec/0.171.0",
        "x-codex-turn-state": "client-turn-state",
        "x-codex-turn-metadata": "{\"turn\":1}",
        "x-codex-window-id": "thread-1:0",
        "x-openai-internal-codex-responses-lite": "true",
      };

      const res = await fetch(`${address}/v1/responses`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ model: "demo-model", input: "hello" }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("retry-after"), "2");
      assert.equal(res.headers.get("x-codex-turn-state"), "upstream-turn-state");
      assert.equal(res.headers.get("set-cookie"), null);
      assert.equal(res.headers.get("authorization"), null);
      assert.equal(res.headers.get("x-private"), null);
      assert.equal(res.headers.get("proxy-authenticate"), null);
      assert.deepEqual(seen[0], { capability: "responses", headers: expectedInbound });

      const compact = await fetch(`${address}/v1/responses/compact`, {
        method: "POST",
        headers: {
          ...requestHeaders,
          "x-api-key": clientSecret,
        },
        body: JSON.stringify({ model: "demo-model", input: "hello" }),
      });
      assert.equal(compact.status, 200);
      assert.equal(compact.headers.get("x-codex-turn-state"), "compact-turn-state");
      assert.equal(compact.headers.get("x-private"), null);
      assert.deepEqual(seen[1], { capability: "responsesCompact", headers: expectedInbound });
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("drops Connection-nominated hop-by-hop headers in both directions while keeping unnominated headers", async () => {
    resetRoutingStateForTests();
    const dataDir = await mkdtemp(join(tmpdir(), "viate-chat-conn-headers-"));
    const store = await AdminStore.open(dataDir);
    const clientSecret = issueClient(store, "conn-headers").secret;
    const created = store.createConnection("demo");
    store.putCredentials(created.id, { token: "upstream" }, "demo");
    store.setActive(created.id, true);
    store.replaceConnectionModels(created.id, [{ id: "demo-model" }]);

    let seenHeaders: Record<string, string> = {};
    const provider: ProviderHandler = {
      id: "demo",
      async responses(request) {
        seenHeaders = request.headers;
        return {
          status: 200,
          headers: {
            connection: "close, X-Codex-Turn-State",
            "content-type": "application/json",
            "retry-after": "3",
            "x-codex-turn-state": "drop-upstream-state",
          },
          body: new Response(JSON.stringify({ id: "resp_conn" })).body,
        };
      },
    };

    const app = await buildApp({
      logger: false,
      modelPrices: zeroModelPrices,
      providers: [provider],
      store,
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const url = new URL(`${address}/v1/responses`);
      const res = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            url,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${clientSecret}`,
                "content-type": "application/json",
                connection: "close, Session-Id",
                "session-id": "fixture-local",
                "thread-id": "keep-thread",
                "x-codex-turn-state": "keep-turn-state",
              },
            },
            (incoming) => {
              const chunks: Buffer[] = [];
              incoming.on("data", (c: Buffer) => chunks.push(c));
              incoming.on("end", () => {
                resolve({
                  status: incoming.statusCode ?? 0,
                  headers: incoming.headers,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          req.on("error", reject);
          req.end(JSON.stringify({ model: "demo-model", input: "hello" }));
        },
      );
      assert.equal(res.status, 200);
      assert.equal(seenHeaders["session-id"], undefined);
      assert.equal(seenHeaders["thread-id"], "keep-thread");
      assert.equal(seenHeaders["x-codex-turn-state"], "keep-turn-state");
      assert.equal(res.headers["x-codex-turn-state"], undefined);
      assert.equal(res.headers["retry-after"], "3");
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
