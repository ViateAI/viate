import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "./config.js";
import {
  RequestLogRecorder,
  buildAbnormalPhaseLog,
  clientErrorMessage,
  readRequestPayload,
  redactLogError,
} from "./request-logs.js";
import { AdminStore } from "./store.js";

describe("RequestLogRecorder", () => {
  let dataDir = "";
  let store: AdminStore;
  let recorder: RequestLogRecorder;

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "viate-recorder-"));
    store = await AdminStore.open(dataDir);
    recorder = new RequestLogRecorder(store, { logPayloads: true });
  });

  after(async () => {
    await recorder.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("writes sqlite metadata and a daily jsonl payload line", async () => {
    recorder.record({
      id: "req-jsonl-1",
      startedAt: Date.now() - 15,
      endedAt: Date.now(),
      endpoint: "chat.completions",
      stream: false,
      status: 200,
      outcome: "success",
      requestModel: "demo",
      upstreamModel: "gpt-4o",
      providerId: "openai-compatible",
      connectionId: "conn-1",
      apiKeyId: "key-1",
      apiKeyPrefix: "viate_abc",
      attempts: [
        {
          seq: 1,
          providerId: "openai-compatible",
          connectionId: "conn-1",
          upstreamModel: "gpt-4o",
          status: 200,
          durationMs: 15,
          error: null,
        },
      ],
      usage: { inputTokens: 9, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 },
      error: null,
      ttfbMs: 4,
      requestBody: { model: "demo", messages: [{ role: "user", content: "hi" }] },
      responseBody: { id: "chatcmpl-1" },
      payloadTruncated: false,
    });
    await recorder.idle();

    const listed = store.listRequestLogs({ model: "demo" });
    assert.equal(listed[0]?.id, "req-jsonl-1");
    assert.equal(listed[0]?.inputTokens, 9);
    assert.equal(listed[0]?.cacheReadTokens, 2);
    assert.equal(listed[0]?.usageSource, "parser");
    assert.ok(listed[0]?.payloadPath);

    const payload = await readRequestPayload(dataDir, listed[0]?.payloadPath ?? null, listed[0]?.payloadOffset ?? null);
    assert.deepEqual(payload?.request, { model: "demo", messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(payload?.response, { status: 200, body: { id: "chatcmpl-1" } });

    const file = await readFile(join(dataDir, listed[0]!.payloadPath!), "utf8");
    assert.match(file, /"id":"req-jsonl-1"/);
    assert.equal(file.trim().split("\n").length, 1);

    const stats = recorder.liveStats();
    assert.equal(stats.requests, 1);
    assert.equal(stats.inputTokens, 9);
    assert.equal(stats.outputTokens, 3);
  });

  it("re-enqueues events and avoids crashing when store insertion fails", async () => {
    const failingEvent = {
      id: "req-fail-1",
      startedAt: Date.now() - 10,
      endedAt: Date.now(),
      endpoint: "chat.completions" as const,
      stream: false,
      status: 500,
      outcome: "upstream_error" as const,
      requestModel: "fail-model",
      upstreamModel: "fail-model",
      providerId: "openai-compatible",
      connectionId: "conn-1",
      apiKeyId: null,
      apiKeyPrefix: null,
      attempts: [],
      usage: null,
      error: "simulated failure",
      ttfbMs: null,
      requestBody: null,
      responseBody: null,
      payloadTruncated: false,
    };

    // Temporarily sabotage insertRequestLog
    const originalInsert = store.insertRequestLog.bind(store);
    let failedOnce = false;
    store.insertRequestLog = (record, attempts) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("disk simulated full");
      }
      return originalInsert(record, attempts);
    };

    try {
      // record should not throw or trigger unhandled rejection
      recorder.record(failingEvent);
      // idle catches flush failure safely
      await recorder.idle();
    } finally {
      // Restore insertRequestLog
      store.insertRequestLog = originalInsert;
    }

    // Subsequent flush should successfully flush the re-enqueued event
    await recorder.idle();
    const listed = store.listRequestLogs({ model: "fail-model" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, "req-fail-1");
  });
});

describe("request log retention", () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.parse("2026-02-01T12:00:00Z");
  const ages = [31, 30, 29, 8, 7, 6, 2, 1, 0];
  const cases: Array<[
    name: string, listDays: string | undefined, payloadDays: string | undefined, keptRows: number[], keptFiles: number[],
  ]> = [
    ["both unset", undefined, undefined, [0, 1, 2, 6], [0, 1, 2, 6, 7]],
    ["legacy setting only", "2", undefined, [0, 1], [0, 1, 2]],
    ["blank payload setting from the environment template", "2", "", [0, 1], [0, 1, 2]],
    ["payload setting only", undefined, "1", [0, 1, 2, 6], [0, 1]],
    ["30-day list and 1-day payloads", "30", "1", [0, 1, 2, 6, 7, 8, 29], [0, 1]],
    ["change only the list setting", "2", "1", [0, 1], [0, 1]],
    ["change only the payload setting; list expires first", "2", "7", [0, 1], [0, 1, 2, 6, 7]],
  ];

  for (const [name, listDays, payloadDays, keptRows, keptFiles] of cases) {
    it(name, async (t) => {
      const dataDir = await mkdtemp(join(tmpdir(), "viate-retention-"));
      const store = await AdminStore.open(dataDir);
      t.after(async () => {
        store.close();
        await rm(dataDir, { recursive: true, force: true });
      });
      t.mock.timers.enable({ apis: ["Date"], now: now - 32 * day });
      // Seed via the recorder, before reopening with the new retention configuration.
      const legacyRecorder = new RequestLogRecorder(store, { logPayloads: true });
      try {
        for (const age of ages) {
          // Midnight on the cutoff date is older than the rolling cutoff at noon.
          const time = Date.parse("2026-02-01T00:00:00Z") - age * day;
          t.mock.timers.setTime(time);
          legacyRecorder.record({
            id: `req-${age}`, startedAt: time, endedAt: time, endpoint: "chat.completions",
            stream: false, status: 200, outcome: "success", requestModel: "demo", upstreamModel: "demo",
            providerId: null, connectionId: null, apiKeyId: null, apiKeyPrefix: null, attempts: [],
            usage: { inputTokens: 9, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
            error: null, ttfbMs: null, requestBody: { prompt: age }, responseBody: { answer: age },
            payloadTruncated: false,
          });
          await legacyRecorder.flush();
        }
      } finally {
        await legacyRecorder.close();
      }

      const config = loadConfig({
        VIATE_DATA_DIR: dataDir,
        VIATE_REQUEST_LOG_RETENTION_DAYS: listDays,
        VIATE_REQUEST_LOG_PAYLOAD_RETENTION_DAYS: payloadDays,
      });
      const recorder = new RequestLogRecorder(store, {
        retentionMs: config.requestLogRetentionMs,
        payloadRetentionMs: config.requestLogPayloadRetentionMs,
      });
      try {
        await recorder.prune(now);
        const rows = store.listRequestLogs({ model: "demo" });
        assert.deepEqual(rows.map((row) => row.id), keptRows.map((age) => `req-${age}`));
        const files = await readdir(join(dataDir, "request-logs"));
        const expectedFiles = keptFiles.map((age) => `${new Date(now - age * day).toISOString().slice(0, 10)}.jsonl`);
        assert.deepEqual(files.sort(), expectedFiles.reverse());
        for (const [i, row] of rows.entries()) {
          const age = keptRows[i]!;
          assert.equal(row.inputTokens, 9);
          const payload = await readRequestPayload(dataDir, row.payloadPath, row.payloadOffset);
          assert.deepEqual(payload, keptFiles.includes(age)
            ? { request: { prompt: age }, response: { status: 200, body: { answer: age } } }
            : null);
        }
      } finally {
        await recorder.close();
      }
    });
  }
});

describe("request log privacy", () => {
  it("keeps gateway messages and hides plugin failures", () => {
    assert.equal(clientErrorMessage("model is required"), "model is required");
    assert.equal(clientErrorMessage("too many requests in flight"), "too many requests in flight");
    assert.equal(clientErrorMessage("unknown model: demo"), "unknown model: demo");
    assert.equal(
      clientErrorMessage("no healthy connection served the model: connect ECONNREFUSED"),
      "no healthy connection served the model",
    );
    assert.equal(clientErrorMessage("provider exploded at https://upstream.internal"), "upstream request failed");
  });

  it("strips addresses, secrets, and mailbox text from logged errors", () => {
    const redacted = redactLogError(
      "provider exploded at https://user:pw@upstream.internal/v1 bearer sk-supersecretvalue ops@example.com 10.1.2.3",
    );
    assert.match(redacted ?? "", /provider exploded/);
    assert.equal(redacted?.includes("upstream.internal"), false);
    assert.equal(redacted?.includes("sk-supersecretvalue"), false);
    assert.equal(redacted?.includes("ops@example.com"), false);
    assert.equal(redacted?.includes("10.1.2.3"), false);
    assert.equal(redacted?.includes("user:pw"), false);
  });

  it("does not write a payload file unless asked", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-recorder-quiet-"));
    const store = await AdminStore.open(dataDir);
    const recorder = new RequestLogRecorder(store);
    try {
      recorder.record({
        id: "req-quiet",
        startedAt: Date.now() - 5,
        endedAt: Date.now(),
        endpoint: "chat.completions",
        stream: false,
        status: 200,
        outcome: "success",
        requestModel: "quiet",
        upstreamModel: "quiet",
        providerId: null,
        connectionId: null,
        apiKeyId: null,
        apiKeyPrefix: null,
        attempts: [],
        usage: null,
        error: null,
        ttfbMs: null,
        requestBody: { messages: [{ role: "user", content: "secret prompt" }] },
        responseBody: { text: "secret answer" },
        payloadTruncated: false,
      });
      await recorder.idle();
      const listed = store.listRequestLogs({ model: "quiet" });
      assert.equal(listed[0]?.payloadPath, null);
      assert.equal(listed[0]?.id, "req-quiet");
    } finally {
      await recorder.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("strips authorization headers and api keys from logged errors", () => {
    const redacted = redactLogError(
      "no healthy connection served the model: authorization: Bearer upstream-token-marker apiKey=upstream-token-marker",
    );
    assert.match(redacted ?? "", /no healthy connection served the model/);
    assert.equal(redacted?.includes("upstream-token-marker"), false);
    assert.equal(redacted?.toLowerCase().includes("authorization"), false);
    assert.equal(redacted?.toLowerCase().includes("apikey"), false);
    assert.equal(redacted?.toLowerCase().includes("bearer"), false);
  });

  it("builds a phase log only for abnormal outcomes", () => {
    const startedAt = Date.parse("2026-11-28T10:20:49.263Z");
    assert.equal(
      buildAbnormalPhaseLog({
        requestId: "req-1",
        reqId: "req-a",
        endpoint: "responses",
        stream: true,
        requestModel: "grok-4.7",
        status: 200,
        outcome: "success",
        startedAt,
        abortAt: null,
        cleanupAt: startedAt + 10,
        handlerStartedAt: startedAt + 1,
        headersAt: startedAt + 2,
        ttfbMs: 3,
        phase: "waiting_first_byte",
        abortSource: "none",
        readFailure: null,
        attempts: [],
      }),
      null,
    );
    const waiting = buildAbnormalPhaseLog({
      requestId: "req-1",
      reqId: "req-a",
      endpoint: "responses",
      stream: true,
      requestModel: "grok-4.7",
      status: 499,
      outcome: "aborted",
      startedAt,
      abortAt: startedAt + 300_000,
      cleanupAt: startedAt + 300_108,
      handlerStartedAt: null,
      headersAt: null,
      ttfbMs: null,
      phase: "before_handler",
      abortSource: "client",
      readFailure: null,
      attempts: [],
    });
    assert.equal(waiting?.phase, "before_handler");
    assert.equal(waiting?.abortSource, "client");
    assert.equal(waiting?.handlerStartMs, null);
    assert.equal(waiting?.headersMs, null);
    assert.equal(waiting?.ttfbMs, null);
    assert.equal(waiting?.durationMs, 300_000);
    assert.equal(waiting?.abortedAtMs, 300_000);
    assert.equal(waiting?.cleanupMs, 300_108);
    assert.equal(waiting?.error, "aborted");
    assert.deepEqual(waiting?.attempts, []);
    assert.equal(waiting?.requestId, "req-1");
    assert.equal(waiting?.reqId, "req-a");
    const streaming = buildAbnormalPhaseLog({
      requestId: "req-1",
      reqId: "req-a",
      endpoint: "responses",
      stream: true,
      requestModel: "grok-4.7",
      status: 499,
      outcome: "aborted",
      startedAt,
      abortAt: startedAt + 40,
      cleanupAt: startedAt + 40,
      handlerStartedAt: startedAt + 5,
      headersAt: startedAt + 12,
      ttfbMs: 18,
      phase: "waiting_first_byte",
      abortSource: "client",
      readFailure: null,
      attempts: [
        {
          seq: 1,
          providerId: "grok",
          connectionId: "conn",
          upstreamModel: "grok-4.7",
          status: 200,
          durationMs: 12,
          error: "authorization: Bearer upstream-token-marker",
        },
      ],
    });
    assert.equal(streaming?.phase, "streaming");
    assert.equal(streaming?.handlerStartMs, 5);
    assert.equal(streaming?.headersMs, 12);
    assert.equal(streaming?.ttfbMs, 18);
    assert.ok((streaming?.headersMs ?? 0) <= (streaming?.ttfbMs ?? 0));
    assert.equal("error" in (streaming?.attempts[0] ?? {}), false);
    assert.equal(JSON.stringify(streaming).includes("upstream-token-marker"), false);
    assert.equal(JSON.stringify(streaming).toLowerCase().includes("authorization"), false);
    const reset = buildAbnormalPhaseLog({
      requestId: "req-1",
      reqId: "req-a",
      endpoint: "responses",
      stream: true,
      requestModel: "grok-4.7",
      status: 200,
      outcome: "upstream_error",
      startedAt,
      abortAt: null,
      cleanupAt: startedAt + 20,
      handlerStartedAt: startedAt + 2,
      headersAt: startedAt + 4,
      ttfbMs: null,
      phase: "waiting_first_byte",
      abortSource: "none",
      readFailure: "upstream",
      attempts: [],
    });
    assert.equal(reset?.phase, "waiting_first_byte");
    assert.equal(reset?.abortSource, "none");
    assert.equal(reset?.abortedAtMs, null);
    assert.equal(reset?.error, "upstream_read_error");
    assert.equal(reset?.ttfbMs, null);
  });
});
