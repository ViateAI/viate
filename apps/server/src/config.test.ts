import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("reads server defaults and overrides", () => {
    const config = loadConfig({
      HOST: "127.0.0.1",
      PORT: "4321",
      VIATE_DATA_DIR: "/tmp/viate-data",
    });
    assert.equal(config.host, "127.0.0.1");
    assert.equal(config.port, 4321);
    assert.equal(config.dataDir, "/tmp/viate-data");
    assert.equal(config.trustProxy, "loopback,uniquelocal");
    assert.equal(config.userMaxInflight, 20);
    assert.equal(config.connectionMaxInflight, 8);
    assert.equal(config.logPayloads, false);
    assert.equal(config.requestLogRetentionMs, 7 * 24 * 60 * 60 * 1000);
    assert.equal(config.publicUrl, null);
  });

  it("reads proxy, in-flight, payload, and retention overrides", () => {
    const config = loadConfig({
      VIATE_DATA_DIR: "/tmp/viate-data",
      VIATE_TRUST_PROXY: "false",
      VIATE_USER_MAX_INFLIGHT: "3",
      VIATE_CONNECTION_MAX_INFLIGHT: "4",
      VIATE_LOG_PAYLOADS: "true",
      VIATE_REQUEST_LOG_RETENTION_DAYS: "2",
    });
    assert.equal(config.trustProxy, false);
    assert.equal(config.userMaxInflight, 3);
    assert.equal(config.connectionMaxInflight, 4);
    assert.equal(config.logPayloads, true);
    assert.equal(config.requestLogRetentionMs, 2 * 24 * 60 * 60 * 1000);
    assert.throws(() => loadConfig({ VIATE_USER_MAX_INFLIGHT: "0" }), /VIATE_USER_MAX_INFLIGHT/);
    assert.throws(() => loadConfig({ VIATE_CONNECTION_MAX_INFLIGHT: "0" }), /VIATE_CONNECTION_MAX_INFLIGHT/);
    assert.equal(loadConfig({ VIATE_TRUST_PROXY: "127.0.0.1,::1" }).trustProxy, "127.0.0.1,::1");
    assert.throws(() => loadConfig({ VIATE_TRUST_PROXY: "1" }), /VIATE_TRUST_PROXY/);
    assert.throws(() => loadConfig({ VIATE_TRUST_PROXY: "beside" }), /VIATE_TRUST_PROXY/);
    assert.throws(() => loadConfig({ VIATE_LOG_PAYLOADS: "sometimes" }), /VIATE_LOG_PAYLOADS/);
  });

  it("rejects invalid payload retention instead of silently inheriting the list retention", () => {
    for (const days of ["0", "-1", "1.5"]) {
      assert.throws(
        () => loadConfig({ VIATE_REQUEST_LOG_PAYLOAD_RETENTION_DAYS: days }),
        /Invalid VIATE_REQUEST_LOG_PAYLOAD_RETENTION_DAYS/,
      );
    }
  });

  it("reads a public issuer and rejects a relative or credentialed URL", () => {
    assert.equal(loadConfig({ VIATE_PUBLIC_URL: " https://viate.example/gateway/ " }).publicUrl, "https://viate.example/gateway");
    assert.equal(loadConfig({ VIATE_PUBLIC_URL: "http://127.0.0.1:4417/" }).publicUrl, "http://127.0.0.1:4417");
    assert.throws(() => loadConfig({ VIATE_PUBLIC_URL: "/viate" }), /VIATE_PUBLIC_URL/);
    assert.throws(() => loadConfig({ VIATE_PUBLIC_URL: "https://user:pass@viate.example" }), /VIATE_PUBLIC_URL/);
  });
});
