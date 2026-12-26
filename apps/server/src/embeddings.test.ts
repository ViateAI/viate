import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import { loggedResponseBody } from "./audio.js";
import { indexModelPrices, resolveModelPrice } from "./model-prices.js";
import { readRequestPayload } from "./request-logs.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore, type RequestLogRecord } from "./store.js";

const MODEL_ID = "BAAI/bge-small-zh-v1.5";
const VECTOR_512 = Array.from({ length: 512 }, (_, idx) => Number(((idx + 1) / 512).toFixed(6)));

describe("embeddings zero-rate loop and payload redaction", () => {
  it("redacts numeric and base64 embedding payloads without mutating the source object", () => {
    const floatSource = {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: VECTOR_512 }],
      model: MODEL_ID,
      usage: { prompt_tokens: 4, total_tokens: 4 },
    };
    const redactedFloat = loggedResponseBody("embeddings", "application/json", floatSource);
    assert.deepEqual(redactedFloat, {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: "«512 dims»" }],
      model: MODEL_ID,
      usage: { prompt_tokens: 4, total_tokens: 4 },
    });
    assert.equal(floatSource.data[0]!.embedding.length, 512);

    const b64 = "AAECAwQFBgc=";
    const b64Source = {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: b64 }],
      model: MODEL_ID,
      usage: { prompt_tokens: 2, total_tokens: 2 },
    };
    assert.deepEqual(loggedResponseBody("embeddings", "application/json", b64Source), {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: `«${b64.length} chars»` }],
      model: MODEL_ID,
      usage: { prompt_tokens: 2, total_tokens: 2 },
    });
    assert.equal(b64Source.data[0]!.embedding, b64);
  });

  it("blocks unpriced embeddings with 400 and never calls upstream", async () => {
    let calls = 0;
    const fixture = await openEmbeddingApp({
      async embeddings() {
        calls += 1;
        return jsonResponse(200, { object: "list", data: [], model: MODEL_ID });
      },
    });
    try {
      const response = await fixture.app.inject({
        method: "POST",
        url: "/v1/embeddings",
        headers: { authorization: `Bearer ${fixture.fundedSecret}` },
        payload: { model: MODEL_ID, input: "unpriced test" },
      });
      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error.message, "model price unavailable");
      assert.equal(calls, 0);
    } finally {
      await fixture.close();
    }
  });

  it("keeps zero-balance users blocked on zero-rate embeddings", async () => {
    let calls = 0;
    const fixture = await openEmbeddingApp({
      async embeddings() {
        calls += 1;
        return jsonResponse(200, {
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: VECTOR_512 }],
          model: MODEL_ID,
          usage: { prompt_tokens: 4, total_tokens: 4 },
        });
      },
    });
    try {
      fixture.store.setModelPriceOverride(MODEL_ID, "0", "0");
      const response = await fixture.app.inject({
        method: "POST",
        url: "/v1/embeddings",
        headers: { authorization: `Bearer ${fixture.zeroSecret}` },
        payload: { model: MODEL_ID, input: "zero balance" },
      });
      assert.equal(response.statusCode, 402);
      assert.equal(calls, 0);
    } finally {
      await fixture.close();
    }
  });

  it("serves zero-rate token and per-request embeddings through a 7x channel with zero charge and redacted logs", async () => {
    const fixture = await openEmbeddingApp({
      async embeddings() {
        return jsonResponse(200, {
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: VECTOR_512 }],
          model: MODEL_ID,
          usage: { prompt_tokens: 7, total_tokens: 7 },
        });
      },
    });
    try {
      const startBalance = balanceNano(fixture.dataDir, fixture.fundedUserId);
      const startLedger = ledgerCount(fixture.dataDir, fixture.fundedUserId);

      for (const mode of ["token", "request"] as const) {
        if (mode === "token") {
          fixture.store.setModelPriceOverride(MODEL_ID, "0", "0");
        } else {
          fixture.store.setModelPriceOverride(MODEL_ID, "0", "0", "0");
        }

        const response = await fixture.app.inject({
          method: "POST",
          url: "/v1/embeddings",
          headers: { authorization: `Bearer ${fixture.fundedSecret}` },
          payload: { model: MODEL_ID, input: `Viate zero-rate ${mode}` },
        });
        assert.equal(response.statusCode, 200);
        const body = response.json() as {
          object: string;
          model: string;
          data: Array<{ embedding: number[]; index: number; object: string }>;
          usage: { prompt_tokens: number; total_tokens: number };
        };
        assert.equal(body.object, "list");
        assert.equal(body.model, MODEL_ID);
        assert.deepEqual(body.data[0]?.embedding, VECTOR_512);
        assert.equal(body.usage.prompt_tokens, 7);
      }

      const logs = await waitForEmbeddingLogs(fixture.store, MODEL_ID, 2);
      for (const row of logs) {
        assert.equal(row.endpoint, "embeddings");
        assert.equal(row.status, 200);
        assert.equal(row.inputTokens, 7);
        assert.equal(row.outputTokens, 0);
        assert.equal(row.usageSource, "parser");
        assert.ok(row.durationMs >= 0);
        assert.ok(row.payloadPath);
        const payload = await readRequestPayload(fixture.dataDir, row.payloadPath, row.payloadOffset);
        assert.deepEqual((payload?.response as { body?: unknown })?.body, {
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: "«512 dims»" }],
          model: MODEL_ID,
          usage: { prompt_tokens: 7, total_tokens: 7 },
        });
      }

      assert.equal(balanceNano(fixture.dataDir, fixture.fundedUserId), startBalance);
      assert.equal(ledgerCount(fixture.dataDir, fixture.fundedUserId), startLedger);
      assert.equal(inflightCount(fixture.dataDir, fixture.fundedUserId), 0);
      assert.equal(holdCount(fixture.dataDir, fixture.fundedUserId), 0);
    } finally {
      await fixture.close();
    }
  });

  it("falls back to estimated usage when upstream omits usage and passes through 422 without retry", async () => {
    let calls = 0;
    const fixture = await openEmbeddingApp({
      async embeddings(request) {
        calls += 1;
        const input = (request.body as { input?: unknown }).input;
        if (input === "too-long") {
          return jsonResponse(422, { error: "Input validation error: max 512 tokens" });
        }
        return jsonResponse(200, {
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: VECTOR_512 }],
          model: MODEL_ID,
        });
      },
    });
    try {
      fixture.store.setModelPriceOverride(MODEL_ID, "0", "0");

      const ok = await fixture.app.inject({
        method: "POST",
        url: "/v1/embeddings",
        headers: { authorization: `Bearer ${fixture.fundedSecret}` },
        payload: { model: MODEL_ID, input: "estimate tokens here" },
      });
      assert.equal(ok.statusCode, 200);

      calls = 0;
      const tooLong = await fixture.app.inject({
        method: "POST",
        url: "/v1/embeddings",
        headers: { authorization: `Bearer ${fixture.fundedSecret}` },
        payload: { model: MODEL_ID, input: "too-long" },
      });
      assert.equal(tooLong.statusCode, 422);
      assert.equal(calls, 1);

      const logs = await waitForEmbeddingLogs(fixture.store, MODEL_ID, 2);
      const estimated = logs.find((row) => row.status === 200);
      const failed = logs.find((row) => row.status === 422);
      assert.equal(estimated?.usageSource, "estimated");
      assert.ok((estimated?.inputTokens ?? 0) > 0);
      assert.equal(failed?.attemptCount, 1);
      assert.equal(fixture.store.getRequestLog(failed!.id)?.attempts.length, 1);
      assert.equal(failed?.status, 422);
    } finally {
      await fixture.close();
    }
  });
});

type EmbeddingFixture = {
  app: App;
  store: AdminStore;
  dataDir: string;
  fundedUserId: string;
  fundedSecret: string;
  zeroSecret: string;
  close: () => Promise<void>;
};

async function openEmbeddingApp(methods: Partial<ProviderHandler>): Promise<EmbeddingFixture> {
  resetRoutingStateForTests();
  const dataDir = await mkdtemp(join(tmpdir(), "viate-embed-"));
  const store = await AdminStore.open(dataDir);
  const channel = store.createChannel({ name: "high-ratio", ratio: "7", rule: { kind: "all" } });
  const funded = store.createUser({ email: "funded@example.com", name: "Funded", password: "password1" });
  store.grantUsd(funded.id, "10");
  store.setUserChannels(funded.id, [channel.id]);
  const fundedKey = store.createApiKey("funded-embed", funded.id, channel.id);

  const zero = store.createUser({ email: "zero@example.com", name: "Zero", password: "password1" });
  store.setUserChannels(zero.id, [channel.id]);
  const zeroKey = store.createApiKey("zero-embed", zero.id, channel.id);

  const conn = store.createConnection("openai-compatible");
  store.putCredentials(conn.id, { baseUrl: "http://local-embed:80", apiKey: "embed-test" }, "local-embed");
  store.replaceConnectionModels(conn.id, [{ id: MODEL_ID, context_length: 512 }]);
  store.setConnectionModelEndpointTypes(conn.id, MODEL_ID, ["openai-embedding"]);
  store.setActive(conn.id, true);

  const emptyIndex = indexModelPrices([]);
  const app = await buildApp({
    logger: false,
    providers: [{ id: "openai-compatible", ...methods }],
    store,
    modelPrices: {
      ready: true,
      lookup: (modelId) => resolveModelPrice(emptyIndex, modelId, (id) => store.getModelPriceOverride(id)),
    },
    logPayloads: true,
  });

  return {
    app,
    store,
    dataDir,
    fundedUserId: funded.id,
    fundedSecret: fundedKey.secret,
    zeroSecret: zeroKey.secret,
    close: async () => {
      await app.close();
      store.close();
      resetRoutingStateForTests();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function jsonResponse(status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  return {
    status,
    headers: { "content-type": "application/json" },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

async function waitForEmbeddingLogs(store: AdminStore, model: string, count: number): Promise<RequestLogRecord[]> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const rows = store.listRequestLogs({ model });
    if (rows.length >= count && rows.every((row) => row.status !== 200 || Boolean(row.payloadPath))) {
      return rows;
    }
    if (Date.now() >= deadline) {
      throw new Error(`expected ${count} request logs for ${model}, got ${rows.length}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function withDb<T>(dataDir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function balanceNano(dataDir: string, userId: string): number {
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT balance_nano FROM users WHERE id = ?").get(userId) as { balance_nano: number };
    return row.balance_nano;
  });
}

function inflightCount(dataDir: string, userId: string): number {
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT inflight FROM users WHERE id = ?").get(userId) as { inflight: number };
    return row.inflight;
  });
}

function ledgerCount(dataDir: string, userId: string): number {
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT COUNT(*) AS count FROM token_ledger WHERE user_id = ?").get(userId) as {
      count: number;
    };
    return row.count;
  });
}

function holdCount(dataDir: string, userId: string): number {
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT COUNT(*) AS count FROM user_balance_holds WHERE user_id = ?").get(userId) as {
      count: number;
    };
    return row.count;
  });
}
