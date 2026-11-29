import assert from "node:assert/strict";
import http from "node:http";
import type { IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, it } from "node:test";
import type { HttpExchange, ProviderHandler } from "@viateai/sdk";
import { buildApp, type App } from "./app.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore, type RequestAttemptRecord, type RequestLogRecord } from "./store.js";
import { issueClient, zeroModelPrices } from "./test-support.js";

const TOKEN = "upstream-token-marker";
const PROMPT = "phase-secret-prompt";

describe("abnormal request phase logs", { concurrency: false, timeout: 20_000 }, () => {
  it("keeps the in-flight attempt when the client disconnects while waiting for headers", async () => {
    let entered = false;
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses(request) {
        entered = true;
        await hangUntil(request.signal);
        return { status: 200, headers: {}, body: null };
      },
    });
    try {
      const req = post(gateway, { model: "demo", input: "hello", stream: true });
      await until(() => entered, "handler was not entered");
      req.destroy();
      const stored = await waitForLog(gateway.store, "demo");
      const phase = onePhase(gateway.lines);
      assert.equal(stored.record.status, 499);
      assert.equal(stored.record.outcome, "aborted");
      assert.equal(stored.record.attemptCount, 1);
      assert.equal(stored.record.providerId, "openai-compatible");
      assert.equal(stored.record.connectionId, gateway.connectionId);
      assert.equal(stored.record.upstreamModel, "demo");
      assert.equal(stored.record.ttfbMs, null);
      assert.equal(stored.attempts.length, 1);
      assert.equal(stored.attempts[0]?.status, null);
      assert.equal(stored.attempts[0]?.error, "aborted");
      assert.equal(stored.attempts[0]?.connectionId, gateway.connectionId);
      assertPhase(phase, stored.record.id);
      assert.equal(phase.phase, "waiting_headers");
      assert.equal(phase.abortSource, "client");
      assert.equal(phase.headersMs, null);
      assert.equal(phase.ttfbMs, null);
      assert.equal(typeof phase.handlerStartMs, "number");
      assert.equal(phase.endpoint, "responses");
      assert.equal(phase.stream, true);
    } finally {
      await gateway.close();
    }
  });

  it("logs waiting_first_byte when headers arrived and the client disconnects before a chunk", async () => {
    let returned = false;
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses(request) {
        const exchange: HttpExchange = {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: silentStream(request.signal),
        };
        returned = true;
        return exchange;
      },
    });
    try {
      const req = post(gateway, { model: "demo", input: "hello", stream: true });
      await until(() => returned, "handler did not return headers");
      req.destroy();
      const stored = await waitForLog(gateway.store, "demo");
      const phase = onePhase(gateway.lines);
      assert.equal(stored.record.outcome, "aborted");
      assert.equal(stored.record.ttfbMs, null);
      assertPhase(phase, stored.record.id);
      assert.equal(phase.phase, "waiting_first_byte");
      assert.equal(phase.abortSource, "client");
      assert.equal(typeof phase.headersMs, "number");
      assert.equal(phase.ttfbMs, null);
    } finally {
      await gateway.close();
    }
  });

  it("logs streaming after the first byte when the client disconnects", async () => {
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses(request) {
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: oneChunkThenHang(request.signal),
        };
      },
    });
    try {
      const { promise, resolve } = Promise.withResolvers<void>();
      const req = post(gateway, { model: "demo", input: "hello", stream: true }, (res) => {
        res.on("data", () => {
          req.destroy();
          resolve();
        });
      });
      await promise;
      const stored = await waitForLog(gateway.store, "demo");
      const phase = onePhase(gateway.lines);
      assert.equal(stored.record.outcome, "aborted");
      assert.equal(typeof stored.record.ttfbMs, "number");
      assertPhase(phase, stored.record.id);
      assert.equal(phase.phase, "streaming");
      assert.equal(phase.abortSource, "client");
      assert.equal(typeof phase.headersMs, "number");
      assert.equal(typeof phase.ttfbMs, "number");
      assert.ok((phase.headersMs as number) <= (phase.ttfbMs as number));
    } finally {
      await gateway.close();
    }
  });

  it("logs before_handler and keeps attempt_count at 0 when no plugin handler runs", async () => {
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses() {
        throw new Error("handler should not run");
      },
    });
    try {
      const response = await gateway.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: `Bearer ${gateway.secret}` },
        payload: { model: "missing-model", input: PROMPT },
      });
      assert.equal(response.statusCode, 404);
      const stored = await waitForLog(gateway.store, "missing-model");
      const phase = onePhase(gateway.lines);
      assert.equal(stored.record.attemptCount, 0);
      assert.equal(stored.record.providerId, null);
      assert.equal(stored.record.connectionId, null);
      assert.equal(stored.attempts.length, 0);
      assertPhase(phase, stored.record.id);
      assert.equal(phase.phase, "before_handler");
      assert.equal(phase.abortSource, "none");
      assert.equal(phase.handlerStartMs, null);
      assert.equal(phase.headersMs, null);
      assert.equal(phase.ttfbMs, null);
      assert.equal(joined(gateway.lines).includes(PROMPT), false);
    } finally {
      await gateway.close();
    }
  });

  it("keeps both attempts when the client disconnects during the second wait", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-phase-retry-"));
    const store = await AdminStore.open(dataDir);
    const lines: string[] = [];
    const secret = issueClient(store, "phase-retry").secret;
    const firstId = publish(store);
    const secondId = publish(store);
    let secondEntered = false;
    const app = await buildLoggedApp(lines, store, {
      id: "openai-compatible",
      async responses(request, connection): Promise<HttpExchange> {
        if (connection.connectionId === firstId) {
          return { status: 503, headers: { "content-type": "application/json" }, body: null };
        }
        secondEntered = true;
        await hangUntil(request.signal);
        return { status: 200, headers: {}, body: null };
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const req = post({ port: portOf(app), secret }, { model: "demo", input: "hello", stream: true });
      await until(() => secondEntered, "second handler was not entered");
      req.destroy();
      const stored = await waitForLog(store, "demo");
      const phase = onePhase(lines);
      assert.equal(stored.record.attemptCount, 2);
      assert.equal(stored.record.connectionId, secondId);
      assert.equal(stored.record.providerId, "openai-compatible");
      assert.equal(stored.attempts.length, 2);
      assert.equal(stored.attempts[0]?.connectionId, firstId);
      assert.equal(stored.attempts[0]?.status, 503);
      assert.equal(stored.attempts[1]?.connectionId, secondId);
      assert.equal(stored.attempts[1]?.status, null);
      assert.equal(stored.attempts[1]?.error, "aborted");
      assertPhase(phase, stored.record.id);
      assert.equal(phase.phase, "waiting_headers");
      assert.equal(phase.abortSource, "client");
      const summary = phase.attempts as Array<{ connectionId?: string; status?: number | null }>;
      assert.equal(summary.length, 2);
      assert.equal(summary[1]?.connectionId, secondId);
      assert.equal(summary[1]?.status, null);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not emit a phase log for a successful stream or a successful buffered response", async () => {
    const encoder = new TextEncoder();
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses(request) {
        const body = request.body as { stream?: boolean };
        if (body.stream) {
          return {
            status: 200,
            headers: { "content-type": "text/event-stream" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode('data: {"type":"response.completed"}\n\n'));
                controller.close();
              },
            }),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: new Response(JSON.stringify({ id: "resp_ok" })).body,
        };
      },
    });
    try {
      const buffered = await gateway.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: `Bearer ${gateway.secret}` },
        payload: { model: "demo", input: "hello" },
      });
      const streamed = await gateway.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: `Bearer ${gateway.secret}` },
        payload: { model: "demo", input: "hello", stream: true },
      });
      assert.equal(buffered.statusCode, 200);
      assert.equal(streamed.statusCode, 200);
      const deadline = Date.now() + 2_000;
      let rows: RequestLogRecord[] = [];
      while (Date.now() < deadline) {
        rows = gateway.store.listRequestLogs({ model: "demo" });
        if (rows.length >= 2) {
          break;
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(resolve);
        await promise;
      }
      assert.equal(rows.length, 2);
      assert.deepEqual(
        rows.map((row) => row.outcome).sort(),
        ["success", "success"],
      );
      assert.equal(phaseLogs(gateway.lines).length, 0);
    } finally {
      await gateway.close();
    }
  });

  it("omits credentials, authorization, and the request body from the phase log", async () => {
    const gateway = await openGateway(
      {
        id: "openai-compatible",
        async responses() {
          throw new Error(`authorization: Bearer ${TOKEN} apiKey=${TOKEN}`);
        },
      },
      { apiKey: TOKEN },
    );
    try {
      const response = await gateway.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: `Bearer ${gateway.secret}` },
        payload: { model: "demo", input: PROMPT },
      });
      assert.equal(response.statusCode, 503);
      const stored = await waitForLog(gateway.store, "demo");
      const phase = onePhase(gateway.lines);
      assert.equal(phase.outcome, "upstream_error");
      assert.equal(stored.record.attemptCount, 1);
      const text = joined(gateway.lines);
      for (const secret of [TOKEN, PROMPT, "authorization", "apiKey", "Bearer", gateway.secret]) {
        assert.equal(text.toLowerCase().includes(secret.toLowerCase()), false, secret);
      }
      assert.equal(JSON.stringify(stored.attempts).toLowerCase().includes(TOKEN), false);
      assert.equal(stored.record.error?.toLowerCase().includes(TOKEN), false);
      assert.equal(Object.hasOwn(phase, "requestBody"), false);
    } finally {
      await gateway.close();
    }
  });

  it("stamps receivedAt before a slow body finishes", async () => {
    // The gateway clock is taken on the real socket. The rest of the body stays
    // withheld, so the inbound stamp has to precede that write.
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses() {
        throw new Error("handler should not run");
      },
    });
    try {
      const payload = JSON.stringify({ model: "missing-model", input: "x".repeat(32 * 1024) });
      let resumeAt = 0;
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const req = http.request(
        {
          host: "127.0.0.1",
          port: gateway.port,
          path: "/v1/responses",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            authorization: `Bearer ${gateway.secret}`,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.write(payload.slice(0, 1));
      const resume = setTimeout(() => {
        resumeAt = Date.now();
        req.end(payload.slice(1));
      }, 200);
      await promise;
      clearTimeout(resume);
      const phase = onePhase(gateway.lines);
      const received = Date.parse(String(phase.receivedAt));
      assert.equal(phase.phase, "before_handler");
      assert.ok(received < resumeAt);
      assert.ok(resumeAt - received >= 100);
    } finally {
      await gateway.close();
    }
  });

  it("records the disconnect without waiting for the upstream body cancel", async () => {
    // The usage reader finishes on client cancel so the user in-flight slot can
    // drop. The connection slot stays until this cancel resolves, and must not
    // be what the phase log calls cleanup.
    let returned = false;
    let cancelFinished = false;
    const { promise: releaseCancel, resolve: finishCancel } = Promise.withResolvers<void>();
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses() {
        returned = true;
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: new ReadableStream({
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              return releaseCancel.then(() => {
                cancelFinished = true;
              });
            },
          }),
        };
      },
    });
    try {
      const req = post(gateway, { model: "demo", input: "hello", stream: true });
      await until(() => returned, "handler did not return headers");
      req.destroy();
      const stored = await waitForLog(gateway.store, "demo");
      const phase = onePhase(gateway.lines);
      assert.equal(cancelFinished, false);
      assert.equal(stored.record.outcome, "aborted");
      assert.equal(phase.phase, "waiting_first_byte");
      assert.equal(phase.abortSource, "client");
      assert.equal(typeof phase.abortedAtMs, "number");
      assert.equal(typeof phase.cleanupMs, "number");
      assert.ok((phase.cleanupMs as number) >= (phase.abortedAtMs as number));
      assert.equal(phase.durationMs, phase.abortedAtMs);
      finishCancel();
    } finally {
      finishCancel();
      await gateway.close();
    }
  });

  it("logs an upstream read failure when a 200 stream errors before the first byte", async () => {
    const marker = "response-body-marker";
    const credential = "crate-77b1";
    const gateway = await openGateway({
      id: "openai-compatible",
      async responses() {
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: new ReadableStream({
            start(controller) {
              controller.error(new Error(`reset ${PROMPT} ${marker} ${credential}`));
            },
          }),
        };
      },
    });
    try {
      await gateway.app
        .inject({
          method: "POST",
          url: "/v1/responses",
          headers: { authorization: `Bearer ${gateway.secret}` },
          payload: { model: "demo", input: PROMPT, stream: true },
        })
        .catch(() => undefined);
      const stored = await waitForLog(gateway.store, "demo");
      const phase = onePhase(gateway.lines);
      assert.equal(stored.record.status, 200);
      assert.equal(stored.record.outcome, "upstream_error");
      assert.equal(stored.record.ttfbMs, null);
      assert.equal(phase.phase, "waiting_first_byte");
      assert.equal(phase.abortSource, "none");
      assert.equal(phase.ttfbMs, null);
      assert.equal(phase.error, "upstream_read_error");
      const text = JSON.stringify(phase);
      for (const secret of [PROMPT, marker, credential]) {
        assert.equal(text.includes(secret), false, secret);
      }
    } finally {
      await gateway.close();
    }
  });

  it("drops unmarked request text, response text, and credentials from the phase log", async () => {
    const marker = "response-body-marker";
    const credential = "crate-77b1";
    const gateway = await openGateway(
      {
        id: "openai-compatible",
        async responses() {
          throw new Error(JSON.stringify({ input: PROMPT, output: marker, credential }));
        },
      },
      { apiKey: credential },
    );
    try {
      const response = await gateway.app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: `Bearer ${gateway.secret}` },
        payload: { model: "demo", input: PROMPT },
      });
      assert.equal(response.statusCode, 503);
      const phase = onePhase(gateway.lines);
      assert.equal(phase.error, "upstream 503");
      const text = JSON.stringify(phase);
      for (const secret of [PROMPT, marker, credential, gateway.secret]) {
        assert.equal(text.includes(secret), false, secret);
      }
    } finally {
      await gateway.close();
    }
  });
});

function assertPhase(phase: Record<string, unknown>, requestId: string): void {
  assert.equal(phase.requestId, requestId);
  assert.match(String(phase.reqId), /^req-/);
  assert.equal(phase.receivedAt === undefined, false);
}

function onePhase(chunks: string[]): Record<string, unknown> {
  const entries = phaseLogs(chunks);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry);
  return entry;
}

function phaseLogs(chunks: string[]): Record<string, unknown>[] {
  return joined(chunks)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === "request phase");
}

function joined(chunks: string[]): string {
  return chunks.join("");
}

async function until(ready: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() >= deadline) {
      throw new Error(message);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

async function waitForLog(
  store: AdminStore,
  model: string,
): Promise<{ record: RequestLogRecord; attempts: RequestAttemptRecord[] }> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const rows = store.listRequestLogs({ model });
    const row = rows[0];
    if (row) {
      const stored = store.getRequestLog(row.id);
      assert.ok(stored);
      return stored;
    }
    if (Date.now() >= deadline) {
      throw new Error(`missing request log for ${model}`);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

function hangUntil(signal: AbortSignal | undefined): Promise<never> {
  const current = signal ?? AbortSignal.abort();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  if (current.aborted) {
    abort();
  } else {
    current.addEventListener("abort", abort, { once: true });
  }
  return promise;
}

function silentStream(signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  const current = signal ?? AbortSignal.abort();
  return new ReadableStream({
    start(controller) {
      const fail = () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (current.aborted) {
        fail();
        return;
      }
      current.addEventListener("abort", fail, { once: true });
    },
  });
}

function oneChunkThenHang(signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  const current = signal ?? AbortSignal.abort();
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"hi"}\n\n'));
      const fail = () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (current.aborted) {
        fail();
        return;
      }
      current.addEventListener("abort", fail, { once: true });
    },
  });
}

type Gateway = {
  app: App;
  store: AdminStore;
  secret: string;
  connectionId: string;
  port: number;
  lines: string[];
  close(): Promise<void>;
};

async function openGateway(provider: ProviderHandler, credentials: unknown = { token: "k" }): Promise<Gateway> {
  resetRoutingStateForTests();
  const dataDir = await mkdtemp(join(tmpdir(), "viate-phase-"));
  const store = await AdminStore.open(dataDir);
  const lines: string[] = [];
  const secret = issueClient(store, "phase").secret;
  const connectionId = publish(store, credentials);
  const app = await buildLoggedApp(lines, store, provider);
  await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    app,
    store,
    secret,
    connectionId,
    port: portOf(app),
    lines,
    async close() {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function buildLoggedApp(lines: string[], store: AdminStore, provider: ProviderHandler): Promise<App> {
  return buildApp({
    logger: {
      level: "info",
      stream: new Writable({
        write(chunk, _encoding, callback) {
          lines.push(String(chunk));
          callback();
        },
      }),
    },
    providers: [provider],
    store,
    modelPrices: zeroModelPrices,
  });
}

function publish(store: AdminStore, credentials: unknown = { token: "k" }): string {
  const created = store.createConnection("openai-compatible");
  store.putCredentials(created.id, credentials, "primary");
  store.setActive(created.id, true);
  store.replaceConnectionModels(created.id, [{ id: "demo" }]);
  return created.id;
}

function portOf(app: App): number {
  const address = app.server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected tcp address");
  }
  return address.port;
}

function post(
  gateway: { port: number; secret: string },
  body: unknown,
  onResponse?: (res: IncomingMessage) => void,
): http.ClientRequest {
  const req = http.request(
    {
      host: "127.0.0.1",
      port: gateway.port,
      path: "/v1/responses",
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${gateway.secret}`,
      },
    },
    onResponse,
  );
  req.on("error", () => {});
  req.end(JSON.stringify(body));
  return req;
}
