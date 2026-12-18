import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HttpExchange, ProviderHandler } from "@viateai/sdk";
import {
  createDispatchPhaseTrace,
  connectionInflightCount,
  deriveMessageHash,
  dispatchRouted,
  orderPool,
  resetRoutingStateForTests,
  RouteError,
} from "./routing.js";
import type { AdminStore, PublishedMember } from "./store.js";

function member(connectionId: string, providerId = "openai-compatible"): PublishedMember {
  return {
    connectionId,
    providerId,
    modelId: "gpt-4o",
    name: "gpt-4o",
    contextLength: null,
    inputModalities: null,
    displayLabel: connectionId,
    keepaliveStatus: "ok",
    createdAt: "2026-01-01T00:00:00.000Z",
    credentials: {},
    settings: {},
  };
}

describe("deriveMessageHash", () => {
  it("hashes the first user turn from chat messages", () => {
    assert.equal(
      deriveMessageHash({ messages: [{ role: "user", content: "hello world" }] })?.length,
      16,
    );
    assert.equal(
      deriveMessageHash({ messages: [{ role: "user", content: "hello world" }] }),
      deriveMessageHash({ input: "hello world" }),
    );
  });

  it("returns null when no user text exists", () => {
    assert.equal(deriveMessageHash({ messages: [{ role: "assistant", content: "hi" }] }), null);
    assert.equal(deriveMessageHash({}), null);
  });

  it("hashes an image prompt when there is no chat turn", () => {
    assert.equal(deriveMessageHash({ prompt: "a lighthouse" })?.length, 16);
    assert.equal(deriveMessageHash({ prompt: "a lighthouse" }), deriveMessageHash({ prompt: "a lighthouse" }));
    assert.notEqual(deriveMessageHash({ prompt: "a lighthouse" }), deriveMessageHash({ prompt: "a harbor" }));
  });
});

describe("orderPool", () => {
  it("promotes sticky after LKGP", () => {
    const ordered = orderPool([member("a"), member("b"), member("c")], {
      lkgpConnectionId: "b",
      stickyConnectionId: "c",
    });
    assert.deepEqual(ordered.map((item) => item.connectionId), ["c", "b", "a"]);
  });
});

describe("dispatchRouted", () => {
  it("records the model id the plugin actually sent upstream", async () => {
    const exchange: HttpExchange = {
      status: 200,
      headers: {},
      body: null,
      upstreamModel: "gpt-5.4-mini-medium",
    };
    const providers = new Map<string, ProviderHandler>([[
      "cursor-oauth",
      {
        id: "cursor-oauth",
        async responses() {
          return exchange;
        },
      },
    ]]);
    const catalog = member("cursor-1", "cursor-oauth");
    catalog.modelId = "gpt-5.4-mini";
    const store = {
      listPublishedMembers: () => [catalog],
      orderMembers: (items: PublishedMember[]) => items,
      getLkgp: () => null,
      setLkgp: () => undefined,
      resolveModelAlias: (model: string) => model,
    } as unknown as AdminStore;
    const routed = await dispatchRouted(
      store,
      providers,
      "responses",
      { body: { model: "gpt-5.4-mini" }, headers: {}, signal: AbortSignal.timeout(1000) },
      AbortSignal.timeout(1000),
    );
    assert.equal(routed.requestModel, "gpt-5.4-mini");
    assert.equal(routed.upstreamModel, "gpt-5.4-mini-medium");
    assert.equal(routed.attempts[0]?.upstreamModel, "gpt-5.4-mini-medium");
  });

  it("sets include_usage on a streaming chat completion and leaves other requests alone", async () => {
    let chatBody: unknown;
    let responseBody: unknown;
    const providers = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions(request) {
            chatBody = request.body;
            return { status: 200, headers: {}, body: null };
          },
          async responses(request) {
            responseBody = request.body;
            return { status: 200, headers: {}, body: null };
          },
        },
      ],
    ]);
    const store = catalogStore([member("conn-1")]);
    await dispatchRouted(
      store,
      providers,
      "chatCompletions",
      {
        body: { model: "gpt-4o", stream: true, stream_options: { include_obfuscation: false } },
        headers: {},
        signal: AbortSignal.timeout(1000),
      },
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(chatBody, {
      model: "gpt-4o",
      stream: true,
      stream_options: { include_obfuscation: false, include_usage: true },
    });
    await dispatchRouted(
      store,
      providers,
      "chatCompletions",
      { body: { model: "gpt-4o", stream: false }, headers: {}, signal: AbortSignal.timeout(1000) },
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(chatBody, { model: "gpt-4o", stream: false });
    await dispatchRouted(
      store,
      providers,
      "responses",
      { body: { model: "gpt-4o", stream: true }, headers: {}, signal: AbortSignal.timeout(1000) },
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(responseBody, { model: "gpt-4o", stream: true });
  });

  it("cancels a discarded upstream body before the next attempt", async () => {
    let discarded = false;
    let kept = false;
    const providers = new Map<string, ProviderHandler>([
      [
        "first",
        {
          id: "first",
          async chatCompletions() {
            return {
              status: 500,
              headers: {},
              body: new ReadableStream<Uint8Array>({
                cancel() {
                  discarded = true;
                },
              }),
            };
          },
        },
      ],
      [
        "second",
        {
          id: "second",
          async chatCompletions() {
            return {
              status: 200,
              headers: {},
              body: new ReadableStream<Uint8Array>({
                cancel() {
                  kept = true;
                },
              }),
            };
          },
        },
      ],
    ]);
    const routed = await dispatchRouted(
      catalogStore([member("bad", "first"), member("good", "second")]),
      providers,
      "chatCompletions",
      { body: { model: "gpt-4o" }, headers: {}, signal: AbortSignal.timeout(1000) },
      AbortSignal.timeout(1000),
    );
    assert.equal(routed.connectionId, "good");
    assert.equal(discarded, true);
    assert.equal(kept, false);
    await routed.exchange.body?.cancel();
  });

  it("holds a connection slot until a forwarded 503 body is cancelled or read", async () => {
    let calls = 0;
    const providers = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions() {
            calls += 1;
            return { status: 503, headers: {}, body: parkedBody() };
          },
        },
      ],
    ]);
    const store = catalogStore([member("busy")]);
    const first = await dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal, undefined, null, 1);
    assert.equal(calls, 1);
    assert.equal(connectionInflightCount("busy"), 1);
    await assert.rejects(
      () => dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal, undefined, null, 1),
      (error: unknown) =>
        error instanceof RouteError && error.statusCode === 429 && error.message === "too many requests in flight",
    );
    assert.equal(calls, 1);
    assert.equal(connectionInflightCount("busy"), 1);
    const pending = first.exchange.body?.cancel();
    assert.equal(connectionInflightCount("busy"), 1);
    await pending;
    assert.equal(connectionInflightCount("busy"), 0);

    const readable = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions() {
            calls += 1;
            return {
              status: 503,
              headers: { "content-type": "application/json" },
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("unavailable"));
                  controller.close();
                },
              }),
            };
          },
        },
      ],
    ]);
    const forwarded = await dispatchRouted(
      store,
      readable,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    assert.equal(connectionInflightCount("busy"), 1);
    await assert.rejects(
      () => dispatchRouted(store, readable, "chatCompletions", routeRequest(), routeRequest().signal, undefined, null, 1),
      (error: unknown) => error instanceof RouteError && error.statusCode === 429,
    );
    assert.equal(calls, 2);
    await new Response(forwarded.exchange.body ?? undefined).arrayBuffer();
    assert.equal(connectionInflightCount("busy"), 0);
  });

  it("skips a full connection and does not call upstream when every candidate is full", async () => {
    const calls: string[] = [];
    const providers = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions(_request, connection) {
            calls.push(connection.connectionId);
            return { status: 200, headers: {}, body: parkedBody() };
          },
        },
      ],
    ]);
    const first = member("full-a");
    const second = member("full-b");
    const held = await dispatchRouted(
      catalogStore([first]),
      providers,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    const skipped = await dispatchRouted(
      catalogStore([first, second]),
      providers,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    assert.deepEqual(calls, ["full-a", "full-b"]);
    assert.equal(skipped.connectionId, "full-b");
    await assert.rejects(
      () =>
        dispatchRouted(
          catalogStore([first, second]),
          providers,
          "chatCompletions",
          routeRequest(),
          routeRequest().signal,
          undefined,
          null,
          1,
        ),
      (error: unknown) =>
        error instanceof RouteError && error.statusCode === 429 && error.message === "too many requests in flight",
    );
    assert.deepEqual(calls, ["full-a", "full-b"]);
    await held.exchange.body?.cancel();
    await skipped.exchange.body?.cancel();
  });

  it("keeps the slot of a retryable failure until that body cancel finishes", async () => {
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
    const { promise: released, resolve: finishCancel } = Promise.withResolvers<void>();
    let secondCalls = 0;
    const providers = new Map<string, ProviderHandler>([
      [
        "first",
        {
          id: "first",
          async chatCompletions() {
            return {
              status: 503,
              headers: {},
              body: new ReadableStream<Uint8Array>({
                cancel() {
                  markEntered();
                  return released;
                },
              }),
            };
          },
        },
      ],
      [
        "second",
        {
          id: "second",
          async chatCompletions() {
            secondCalls += 1;
            assert.equal(connectionInflightCount("retry-a"), 1);
            return { status: 200, headers: {}, body: parkedBody() };
          },
        },
      ],
    ]);
    const pending = dispatchRouted(
      catalogStore([member("retry-a", "first"), member("retry-b", "second")]),
      providers,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    await entered;
    assert.equal(connectionInflightCount("retry-a"), 1);
    finishCancel();
    const routed = await pending;
    assert.equal(secondCalls, 1);
    assert.equal(connectionInflightCount("retry-a"), 0);
    assert.equal(connectionInflightCount("retry-b"), 1);
    await routed.exchange.body?.cancel();
  });

  it("cancels the previous 503 when the client aborts during failover, before the next handler finishes", async () => {
    const client = new AbortController();
    const { promise: bEntered, resolve: markBEntered } = Promise.withResolvers<void>();
    const { promise: bRelease, resolve: finishB } = Promise.withResolvers<void>();
    const { promise: aCancelDone, resolve: finishACancel } = Promise.withResolvers<void>();
    let aCalls = 0;
    let aCancels = 0;
    let bReturned = false;
    const providers = new Map<string, ProviderHandler>([
      [
        "first",
        {
          id: "first",
          async chatCompletions() {
            aCalls += 1;
            return {
              status: 503,
              headers: {},
              body: new ReadableStream<Uint8Array>({
                pull() {
                  return new Promise(() => {});
                },
                cancel() {
                  aCancels += 1;
                  return aCancelDone;
                },
              }),
            };
          },
        },
      ],
      [
        "second",
        {
          id: "second",
          async chatCompletions() {
            markBEntered();
            await bRelease;
            bReturned = true;
            return { status: 200, headers: {}, body: parkedBody() };
          },
        },
      ],
    ]);
    const pending = dispatchRouted(
      catalogStore([member("fail-a", "first"), member("fail-b", "second")]),
      providers,
      "chatCompletions",
      routeRequest(),
      client.signal,
      undefined,
      null,
      1,
    );
    await bEntered;
    assert.equal(aCalls, 1);
    assert.equal(aCancels, 0);
    assert.equal(connectionInflightCount("fail-a"), 1);
    assert.equal(connectionInflightCount("fail-b"), 1);
    client.abort();
    const started = Date.now();
    while (aCancels < 1 && Date.now() - started < 1000) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(aCancels, 1);
    assert.equal(bReturned, false);
    assert.equal(connectionInflightCount("fail-a"), 1);
    assert.equal(connectionInflightCount("fail-b"), 1);
    await assert.rejects(
      () =>
        dispatchRouted(
          catalogStore([member("fail-a", "first"), member("fail-b", "second")]),
          providers,
          "chatCompletions",
          routeRequest(),
          routeRequest().signal,
          undefined,
          null,
          1,
        ),
      (error: unknown) =>
        error instanceof RouteError && error.statusCode === 429 && error.message === "too many requests in flight",
    );
    assert.equal(aCalls, 1);
    finishACancel();
    const releasedAt = Date.now();
    while (connectionInflightCount("fail-a") !== 0 && Date.now() - releasedAt < 1000) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(connectionInflightCount("fail-a"), 0);
    assert.equal(bReturned, false);
    assert.equal(connectionInflightCount("fail-b"), 1);
    const followed = await dispatchRouted(
      catalogStore([member("fail-a", "first"), member("fail-b", "second")]),
      providers,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    assert.equal(aCalls, 2);
    assert.equal(followed.connectionId, "fail-a");
    assert.equal(followed.exchange.status, 503);
    assert.equal(bReturned, false);
    finishB();
    const first = await pending;
    assert.equal(first.connectionId, "fail-b");
    assert.equal(bReturned, true);
    await followed.exchange.body?.cancel();
    await first.exchange.body?.cancel();
    assert.equal(connectionInflightCount("fail-a"), 0);
    assert.equal(connectionInflightCount("fail-b"), 0);
  });

  it("releases a slot when the handler throws before producing a body", async () => {
    let calls = 0;
    const providers = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions() {
            calls += 1;
            throw new Error("socket down");
          },
        },
      ],
    ]);
    const store = catalogStore([member("thrown")]);
    await assert.rejects(
      () => dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal, undefined, null, 1),
      (error: unknown) => error instanceof RouteError && error.statusCode === 503,
    );
    assert.equal(connectionInflightCount("thrown"), 0);
    await assert.rejects(
      () => dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal, undefined, null, 1),
      (error: unknown) => error instanceof RouteError && error.statusCode === 503,
    );
    assert.equal(calls, 2);
    assert.equal(connectionInflightCount("thrown"), 0);
  });

  it("defaults one published connection to 8 shared in-flight calls", async () => {
    let calls = 0;
    const providers = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions() {
            calls += 1;
            return { status: 200, headers: {}, body: parkedBody() };
          },
        },
      ],
    ]);
    const store = catalogStore([member("cap-default")]);
    const bodies: Array<ReadableStream<Uint8Array> | null> = [];
    try {
      for (let i = 0; i < 8; i += 1) {
        const routed = await dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal);
        bodies.push(routed.exchange.body);
      }
      assert.equal(calls, 8);
      assert.equal(connectionInflightCount("cap-default"), 8);
      await assert.rejects(
        () => dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal),
        (error: unknown) =>
          error instanceof RouteError && error.statusCode === 429 && error.message === "too many requests in flight",
      );
      assert.equal(calls, 8);
    } finally {
      await Promise.all(bodies.map((body) => body?.cancel()));
    }
    assert.equal(connectionInflightCount("cap-default"), 0);
  });

  it("cancels an undelivered success body when setLkgp throws and holds the slot until cancel finishes", async () => {
    let calls = 0;
    let cancelCount = 0;
    const { promise: cancelFinished, resolve: finishCancel } = Promise.withResolvers<void>();
    let failLkgp = true;
    const providers = new Map<string, ProviderHandler>([
      [
        "openai-compatible",
        {
          id: "openai-compatible",
          async chatCompletions() {
            calls += 1;
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("{\"ok\":true}"));
                },
                pull() {
                  return new Promise(() => {});
                },
                cancel() {
                  cancelCount += 1;
                  return cancelFinished;
                },
              }),
            };
          },
        },
      ],
    ]);
    const store = catalogStore([member("lkgp-slot")]);
    store.setLkgp = () => {
      if (failLkgp) {
        throw new Error("lkgp write failed");
      }
    };
    const first = dispatchRouted(
      store,
      providers,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    const started = Date.now();
    while (cancelCount < 1 && Date.now() - started < 2000) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(cancelCount, 1);
    assert.equal(calls, 1);
    assert.equal(connectionInflightCount("lkgp-slot"), 1);
    await assert.rejects(
      () =>
        dispatchRouted(store, providers, "chatCompletions", routeRequest(), routeRequest().signal, undefined, null, 1),
      (error: unknown) =>
        error instanceof RouteError && error.statusCode === 429 && error.message === "too many requests in flight",
    );
    assert.equal(calls, 1);
    assert.equal(connectionInflightCount("lkgp-slot"), 1);
    finishCancel();
    await assert.rejects(
      first,
      (error: unknown) => error instanceof RouteError && error.statusCode === 503,
    );
    assert.equal(connectionInflightCount("lkgp-slot"), 0);
    failLkgp = false;
    const second = await dispatchRouted(
      store,
      providers,
      "chatCompletions",
      routeRequest(),
      routeRequest().signal,
      undefined,
      null,
      1,
    );
    assert.equal(calls, 2);
    assert.equal(second.exchange.status, 200);
    const pending = second.exchange.body?.cancel();
    assert.equal(connectionInflightCount("lkgp-slot"), 1);
    await pending;
    assert.equal(connectionInflightCount("lkgp-slot"), 0);
  });

  it("does not record an attempt when the client aborts before any handler", async () => {
    resetRoutingStateForTests();
    let called = false;
    const trace = createDispatchPhaseTrace();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        dispatchRouted(
          catalogStore([member("conn-1")]),
          new Map<string, ProviderHandler>([
            [
              "openai-compatible",
              {
                id: "openai-compatible",
                async responses() {
                  called = true;
                  return { status: 200, headers: {}, body: null };
                },
              },
            ],
          ]),
          "responses",
          { body: { model: "gpt-4o" }, headers: {}, signal: AbortSignal.timeout(1_000) },
          controller.signal,
          undefined,
          null,
          undefined,
          trace,
        ),
      (error: unknown) => {
        assert.ok(error instanceof RouteError);
        assert.equal(error.attempts.length, 0);
        assert.equal(error.statusCode, 499);
        return true;
      },
    );
    assert.equal(called, false);
    assert.equal(trace.phase, "before_handler");
    assert.equal(trace.handlerStartedAt, null);
    assert.equal(trace.headersAt, null);
  });

  it("records the in-flight attempt when the client aborts while waiting for headers", async () => {
    resetRoutingStateForTests();
    const controller = new AbortController();
    const trace = createDispatchPhaseTrace();
    const pending = dispatchRouted(
      catalogStore([member("conn-1")]),
      new Map<string, ProviderHandler>([
        [
          "openai-compatible",
          {
            id: "openai-compatible",
            async responses() {
              const { promise, reject } = Promise.withResolvers<never>();
              const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              if (controller.signal.aborted) {
                abort();
              } else {
                controller.signal.addEventListener("abort", abort, { once: true });
              }
              await promise;
              return { status: 200, headers: {}, body: null };
            },
          },
        ],
      ]),
      "responses",
      { body: { model: "gpt-4o" }, headers: {}, signal: controller.signal },
      controller.signal,
      undefined,
      null,
      undefined,
      trace,
    );
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof RouteError);
      assert.equal(error.attempts.length, 1);
      assert.equal(error.attempts[0]?.providerId, "openai-compatible");
      assert.equal(error.attempts[0]?.connectionId, "conn-1");
      assert.equal(error.attempts[0]?.upstreamModel, "gpt-4o");
      assert.equal(error.attempts[0]?.status, null);
      assert.equal(error.attempts[0]?.error, "aborted");
      assert.ok((error.attempts[0]?.durationMs ?? -1) >= 0);
      return true;
    });
    assert.equal(trace.phase, "waiting_headers");
    assert.equal(trace.headersAt, null);
    assert.equal(typeof trace.handlerStartedAt, "number");
  });

  it("keeps earlier attempts when the client aborts the next wait", async () => {
    resetRoutingStateForTests();
    const controller = new AbortController();
    let secondEntered = false;
    const pending = dispatchRouted(
      catalogStore([member("bad", "first"), member("good", "second")]),
      new Map<string, ProviderHandler>([
        [
          "first",
          {
            id: "first",
            async responses() {
              return { status: 503, headers: {}, body: null };
            },
          },
        ],
        [
          "second",
          {
            id: "second",
            async responses() {
              secondEntered = true;
              const { promise, reject } = Promise.withResolvers<never>();
              const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              if (controller.signal.aborted) {
                abort();
              } else {
                controller.signal.addEventListener("abort", abort, { once: true });
              }
              await promise;
              return { status: 200, headers: {}, body: null };
            },
          },
        ],
      ]),
      "responses",
      { body: { model: "gpt-4o" }, headers: {}, signal: controller.signal },
      controller.signal,
    );
    const deadline = Date.now() + 1_000;
    while (!secondEntered) {
      if (Date.now() >= deadline) {
        throw new Error("second handler was not entered");
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
    }
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof RouteError);
      assert.equal(error.attempts.length, 2);
      assert.equal(error.attempts[0]?.connectionId, "bad");
      assert.equal(error.attempts[0]?.status, 503);
      assert.equal(error.attempts[1]?.connectionId, "good");
      assert.equal(error.attempts[1]?.status, null);
      assert.equal(error.attempts[1]?.error, "aborted");
      return true;
    });
  });

  it("restores both timestamps from the attempt whose response is returned", async (t) => {
    // Date is the production clock. Advance it inside the first attempt so the
    // selected attempt cannot share a millisecond with the attempt that throws.
    t.mock.timers.enable({ apis: ["Date"] });
    resetRoutingStateForTests();
    const trace = createDispatchPhaseTrace();
    let secondStarted = 0;
    const routed = await dispatchRouted(
      catalogStore([member("bad", "first"), member("good", "second")]),
      new Map<string, ProviderHandler>([
        [
          "first",
          {
            id: "first",
            async responses() {
              t.mock.timers.tick(5);
              return { status: 503, headers: {}, body: null };
            },
          },
        ],
        [
          "second",
          {
            id: "second",
            async responses() {
              secondStarted = Date.now();
              throw new Error('{"input":"phase-secret-prompt","credential":"crate-77b1"}');
            },
          },
        ],
      ]),
      "responses",
      { body: { model: "gpt-4o" }, headers: {}, signal: AbortSignal.timeout(1_000) },
      AbortSignal.timeout(1_000),
      undefined,
      null,
      undefined,
      trace,
    );
    assert.equal(routed.connectionId, "bad");
    assert.equal(routed.exchange.status, 503);
    assert.equal(trace.phase, "waiting_first_byte");
    assert.equal(typeof trace.handlerStartedAt, "number");
    assert.equal(typeof trace.headersAt, "number");
    assert.ok((trace.handlerStartedAt ?? 0) <= (trace.headersAt ?? 0));
    assert.ok((trace.headersAt ?? 0) <= secondStarted);
    assert.ok((trace.handlerStartedAt ?? 0) < secondStarted);
  });
});

function routeRequest(): { body: { model: string }; headers: Record<string, string>; signal: AbortSignal } {
  return { body: { model: "gpt-4o" }, headers: {}, signal: new AbortController().signal };
}

function parkedBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
  });
}

function catalogStore(members: PublishedMember[]): AdminStore {
  return {
    listPublishedMembers: () => members,
    orderMembers: (items: PublishedMember[]) => items,
    getLkgp: () => null,
    setLkgp: () => undefined,
    resolveModelAlias: (model: string) => model,
  } as unknown as AdminStore;
}
