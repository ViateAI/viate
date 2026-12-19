import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createPluginLogger,
  definePlugin,
  INBOUND_HEADER_ALLOWLIST,
  OUTBOUND_HEADER_ALLOWLIST,
  pickAllowedHeaders,
  silentPluginLogger,
} from "./index.js";

describe("definePlugin", () => {
  it("returns the plugin when id and register are present", () => {
    const plugin = definePlugin({
      id: "example",
      register() {},
    });
    assert.equal(plugin.id, "example");
  });

  it("rejects a missing id", () => {
    assert.throws(
      () =>
        definePlugin({
          id: "  ",
          register() {},
        }),
      /plugin id is required/,
    );
  });

  it("silentPluginLogger no-ops and returns itself from child", () => {
    const log = silentPluginLogger();
    log.debug("ignored");
    log.info({ token: "secret" }, "ignored");
    log.warn("ignored");
    log.error({ err: new Error("boom") }, "ignored");
    log.child({ plugin: "demo" }).warn("ignored");
  });
});

describe("createPluginLogger", () => {
  it("writes levels, merges child bindings, and keeps the host sink framework-agnostic", () => {
    const writes: Array<{
      level: string;
      fields: Record<string, unknown> | undefined;
      message: string;
    }> = [];
    const log = createPluginLogger((level, fields, message) => {
      writes.push({ level, fields, message });
    }).child({ plugin: "grok" });
    log.warn("plain");
    log.warn({ connectionId: "c1", status: 400 }, "token refresh failed");
    log.child({ connectionId: "c2" }).error({ err: "timeout" }, "keepalive failed");
    assert.deepEqual(writes, [
      { level: "warn", fields: { plugin: "grok" }, message: "plain" },
      {
        level: "warn",
        fields: { plugin: "grok", connectionId: "c1", status: 400 },
        message: "token refresh failed",
      },
      {
        level: "error",
        fields: { plugin: "grok", connectionId: "c2", err: "timeout" },
        message: "keepalive failed",
      },
    ]);
  });
});

describe("pickAllowedHeaders", () => {
  it("copies allowlisted protocol headers and drops auth cookies", () => {
    const picked = pickAllowedHeaders({
      Authorization: "Bearer client-secret",
      Cookie: "viate_admin=abc",
      "Anthropic-Beta": "tools-2024",
      "openai-beta": "assistants=v2",
      "x-api-key": "nope",
    });
    assert.deepEqual(picked, {
      "anthropic-beta": "tools-2024",
      "openai-beta": "assistants=v2",
    });
  });

  it("allows session, client identity, and Codex sticky routing headers while blocking sensitive and prototype keys", () => {
    const inboundHeaders: Record<string, string | string[] | undefined> = {
      "Anthropic-Beta": "tools-2024",
      "Anthropic-Version": "2023-06-01",
      "OpenAI-Beta": "assistants=v2",
      "Session-Id": "sess-hyphen",
      Session_Id: "sess-underscore",
      "X-Session-Id": ["sess-x-first", "sess-x-second"],
      "X-Session-Affinity": "affinity-1",
      Conversation_Id: "conv-underscore",
      "Conversation-Id": "conv-hyphen",
      "Thread-Id": "thread-1",
      "X-Client-Request-Id": "req-1",
      Originator: "codex_exec",
      Version: "0.171.0",
      "User-Agent": "codex_exec/0.171.0",
      "X-Codex-Turn-State": "turn-state-1",
      "X-Codex-Turn-Metadata": "{\"turn\":1}",
      "X-Codex-Window-Id": "thread-1:0",
      "X-OpenAI-Internal-Codex-Responses-Lite": "true",
      Authorization: "Bearer client-secret",
      "X-Api-Key": "client-key",
      Cookie: "viate_admin=abc",
      "Set-Cookie": "viate_admin=abc",
      Host: "example.com",
      Origin: "https://example.com",
      Referer: "https://example.com/chat",
      "X-Viate-Csrf": "csrf-token",
      "X-Forwarded-For": "203.0.113.1",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "proxy.example.com",
      Forwarded: "for=203.0.113.1",
      Connection: "keep-alive",
      "Keep-Alive": "timeout=5",
      "Transfer-Encoding": "chunked",
      TE: "trailers",
      Upgrade: "websocket",
      "Proxy-Authenticate": "Basic",
      "Proxy-Authorization": "Basic secret",
      "Content-Length": "42",
      Expect: "100-continue",
      "X-Private": "secret",
      constructor: "polluted",
      toString: "polluted",
      valueOf: "polluted",
      hasOwnProperty: "polluted",
      ["__proto__"]: "polluted",
    };

    assert.deepEqual(pickAllowedHeaders(inboundHeaders, INBOUND_HEADER_ALLOWLIST), {
      "anthropic-beta": "tools-2024",
      "anthropic-version": "2023-06-01",
      "openai-beta": "assistants=v2",
      "session-id": "sess-hyphen",
      session_id: "sess-underscore",
      "x-session-id": "sess-x-first",
      "x-session-affinity": "affinity-1",
      conversation_id: "conv-underscore",
      "conversation-id": "conv-hyphen",
      "thread-id": "thread-1",
      "x-client-request-id": "req-1",
      originator: "codex_exec",
      version: "0.171.0",
      "user-agent": "codex_exec/0.171.0",
      "x-codex-turn-state": "turn-state-1",
      "x-codex-turn-metadata": "{\"turn\":1}",
      "x-codex-window-id": "thread-1:0",
      "x-openai-internal-codex-responses-lite": "true",
    });

    const outbound = new Headers({
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "retry-after": "3",
      "x-codex-turn-state": "state-next",
      "set-cookie": "sid=leak",
      "x-private": "leak",
      authorization: "Bearer upstream-leak",
    });
    assert.deepEqual(pickAllowedHeaders(outbound, OUTBOUND_HEADER_ALLOWLIST), {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "retry-after": "3",
      "x-codex-turn-state": "state-next",
    });

    assert.deepEqual(pickAllowedHeaders({ Constructor: "nope", toString: "nope" }, ["TOSTRING"]), {
      tostring: "nope",
    });
    assert.deepEqual(pickAllowedHeaders({ Constructor: "nope", toString: "nope" }, []), {});
  });

  it("excludes Connection-nominated hop-by-hop headers case-insensitively across objects and Headers", () => {
    assert.deepEqual(
      pickAllowedHeaders(
        {
          Connection: "close, Session-Id",
          connection: ["X-Codex-Turn-State"],
          "session-id": "drop-me",
          "x-codex-turn-state": "drop-me-too",
          "thread-id": "keep-me",
          "x-client-request-id": "req-keep",
        },
        INBOUND_HEADER_ALLOWLIST,
      ),
      {
        "thread-id": "keep-me",
        "x-client-request-id": "req-keep",
      },
    );

    const inboundMixed: Record<string, string | string[] | undefined> = {
      CONNECTION: ["keep-alive", "Originator, x-session-id"],
      originator: "drop-originator",
      "x-session-id": "drop-x-session",
      "thread-id": "keep-thread",
    };
    assert.deepEqual(pickAllowedHeaders(inboundMixed, INBOUND_HEADER_ALLOWLIST), {
      "thread-id": "keep-thread",
    });

    const outbound = new Headers();
    outbound.append("Connection", "close, X-Codex-Turn-State");
    outbound.append("content-type", "application/json");
    outbound.append("x-codex-turn-state", "drop-turn-state");
    outbound.append("retry-after", "3");
    assert.deepEqual(pickAllowedHeaders(outbound, OUTBOUND_HEADER_ALLOWLIST), {
      "content-type": "application/json",
      "retry-after": "3",
    });
  });
});
