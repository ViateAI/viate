import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { PluginManager } from "@viateai/plugin-manager";
import { createApp, registerApp, type App } from "./app.js";
import { PluginRuntime } from "./plugin-runtime.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore } from "./store.js";
import { issueClient, seedTestAdmin, testAdminAccount, zeroModelPrices } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";
const PLUGIN_MANAGER_FIXTURES = fileURLToPath(new URL("../../../packages/plugin-manager/test/fixtures", import.meta.url));
const SERVER_FIXTURES = fileURLToPath(new URL("../test/fixtures", import.meta.url));

type Session = { cookie: string; csrf: string };

let packDir = "";

describe("plugin hot swap", { timeout: 300_000 }, () => {
  let dataDir = "";
  let store: AdminStore;
  let app: App;
  let manager: PluginManager;
  let runtime: PluginRuntime;
  let clientSecret = "";
  let session: Session;
  let connectionId = "";

  before(async () => {
    resetRoutingStateForTests();
    dataDir = await mkdtemp(join(tmpdir(), "viate-hot-"));
    packDir = await mkdtemp(join(tmpdir(), "viate-hot-pack-"));
    store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    clientSecret = issueClient(store, "hot tests").secret;
    manager = new PluginManager({ dataDir });
    app = createApp({ logger: false });
    runtime = new PluginRuntime({ manager, log: app.log });
    await runtime.reload();
    await registerApp(app, {
      pluginRuntime: runtime,
      pluginManager: manager,
      store,
      modelPrices: zeroModelPrices,
    });
    runtime.start();
    session = await login(app);
  });

  after(async () => {
    await app.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(packDir, { recursive: true, force: true });
  });

  it("installs from the admin console and serves requests without a restart", async () => {
    const installed = await install(app, session, await packFixture("hot-plugin-v1"));
    assert.equal(installed.log.status, "success");
    assert.equal(installed.log.restartRequired, false);
    assert.doesNotMatch(installed.log.message, /restart/);
    assert.equal(installed.plugins.length, 1);
    assert.equal(installed.plugins[0]?.version, "1.0.0");
    assert.equal(installed.plugins[0]?.status, "active");
    assert.equal(installed.plugins[0]?.restartRequired, false);
    assert.deepEqual(installed.plugins[0]?.capabilities, ["chatCompletions"]);

    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "hot-plugin", credentials: { token: "t" } },
    });
    assert.equal(created.statusCode, 200);
    connectionId = created.json().connection.id as string;
    const activated = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${connectionId}/activate`,
    });
    assert.equal(activated.statusCode, 200);
    const modelled = await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${connectionId}/models`,
      payload: { id: "hot-model", endpointTypes: ["openai"] },
    });
    assert.equal(modelled.statusCode, 200);

    assert.equal(await chat(app, clientSecret), "v1");
  });

  it("finishes in-flight work on the old version and serves the new one immediately", async () => {
    // Real clock on purpose: the fixture provider holds this response for
    // 1200ms so the update below really lands mid-request.
    const inFlight = chat(app, clientSecret);
    await delay(100);
    const updated = await install(app, session, await packFixture("hot-plugin-v2"));
    const swappedAt = Date.now();
    assert.equal(updated.log.restartRequired, false);
    assert.equal(updated.plugins[0]?.version, "2.0.0");
    assert.equal(updated.plugins[0]?.status, "active");

    const finished = await inFlight;
    assert.equal(finished, "v1");
    assert.ok(Date.now() >= swappedAt);
    assert.equal(await chat(app, clientSecret), "v2");

    const stillSignedIn = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: session.cookie },
    });
    assert.equal(stillSignedIn.statusCode, 200);
    assert.equal(stillSignedIn.json().canAdmin, true);
  });

  it("unloads on remove, keeps credentials, marks subscriptions orphaned, and restores on reinstall", async () => {
    const removed = await remove(app, session, "@viate-test/hot-plugin");
    assert.equal(removed.log.status, "success");
    assert.deepEqual(removed.plugins, []);

    const call = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: bearer(clientSecret),
      payload: { model: "hot-model", messages: [] },
    });
    assert.equal(call.statusCode, 404);

    const connections = await authed(app, session, { method: "GET", url: "/api/admin/connections" });
    const stored = (connections.json().connections as Array<{ id: string; hasCredentials: boolean }>).find(
      (connection) => connection.id === connectionId,
    );
    assert.equal(stored?.hasCredentials, true);

    const orphaned = await authed(app, session, { method: "GET", url: "/api/admin/subscriptions" });
    const orphanView = (orphaned.json().subscriptions as Array<{ connectionId: string; orphan: boolean }>).find(
      (view) => view.connectionId === connectionId,
    );
    assert.equal(orphanView?.orphan, true);

    const reinstalled = await install(app, session, await packFixture("hot-plugin-v2"));
    assert.equal(reinstalled.plugins[0]?.status, "active");
    assert.equal(await chat(app, clientSecret), "v2");
    const restored = await authed(app, session, { method: "GET", url: "/api/admin/subscriptions" });
    const restoredView = (restored.json().subscriptions as Array<{ connectionId: string; orphan: boolean }>).find(
      (view) => view.connectionId === connectionId,
    );
    assert.equal(restoredView?.orphan, false);
  });

  it("picks up a CLI install on the running server and honours the reload endpoint", async () => {
    await manager.remove("@viate-test/hot-plugin");
    await waitFor(async () => runtime.generation === (await manager.activeGeneration()), 5_000);
    assert.equal(
      await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: bearer(clientSecret),
        payload: { model: "hot-model", messages: [] },
      }).then((response) => response.statusCode),
      404,
    );

    await manager.add(await packFixture("hot-plugin-v3"));
    await waitFor(async () => runtime.generation === (await manager.activeGeneration()), 5_000);
    assert.equal(await chat(app, clientSecret), "v3");

    const reloaded = await authed(app, session, { method: "POST", url: "/api/admin/plugins/reload" });
    assert.equal(reloaded.statusCode, 200);
    assert.equal(reloaded.json().error, null);
    assert.equal(reloaded.json().plugins[0]?.status, "active");
  });

  it("isolates a broken plugin and reports only its own error", async () => {
    const installed = await install(app, session, await packFixture("broken-plugin", PLUGIN_MANAGER_FIXTURES));
    assert.equal(installed.log.status, "success");
    assert.equal(installed.plugins.length, 2);
    const broken = installed.plugins.find((plugin) => plugin.name === "@viate-test/broken-plugin");
    assert.match(broken?.error ?? "", /broken plugin exploded/);
    const healthy = installed.plugins.find((plugin) => plugin.name === "@viate-test/hot-plugin");
    assert.equal(healthy?.error, null);
    assert.equal(await chat(app, clientSecret), "v3");
  });
});

async function chat(app: App, secret: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: bearer(secret),
    payload: { model: "hot-model", messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(response.statusCode, 200);
  return response.json().choices[0].message.content as string;
}

type PluginResult = {
  plugins: Array<{
    name: string;
    version: string;
    status: string;
    restartRequired: boolean;
    error: string | null;
    capabilities: string[];
  }>;
  log: { status: string; message: string; restartRequired: boolean };
};

async function install(app: App, session: Session, source: string): Promise<PluginResult> {
  const response = await authed(app, session, {
    method: "POST",
    url: "/api/admin/plugins/install",
    payload: { source },
  });
  assert.equal(response.statusCode, 200);
  return response.json() as PluginResult;
}

async function remove(app: App, session: Session, name: string): Promise<PluginResult> {
  const response = await authed(app, session, {
    method: "POST",
    url: "/api/admin/plugins/remove",
    payload: { name },
  });
  assert.equal(response.statusCode, 200);
  return response.json() as PluginResult;
}

async function login(app: App): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: originHeaders(),
    payload: testAdminAccount,
  });
  assert.equal(response.statusCode, 200);
  const setCookie = response.headers["set-cookie"];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = cookies.map((part) => String(part).split(";")[0]).join("; ");
  assert.match(cookie, /viate_web=/);
  return { cookie, csrf: response.json().csrf as string };
}

function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "POST"; url: string; payload?: Record<string, unknown> },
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

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}

/**
 * The watcher debounce and its poll interval are real timers, so waiting for a
 * CLI change must observe the clock rather than a fake one.
 */
async function waitFor(check: () => Promise<boolean>, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await delay(50);
  }
  assert.fail("condition was not met before the deadline");
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function packFixture(name: string, root = SERVER_FIXTURES): Promise<string> {
  const result = await run("npm", ["pack", "--pack-destination", packDir], join(root, name));
  const fileName = result.trim().split("\n").at(-1);
  if (!fileName) {
    throw new Error("npm pack produced no tarball name");
  }
  return join(packDir, fileName);
}

function run(command: string, args: string[], cwd: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(command, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("close", (status) => {
    if (status === 0) {
      resolve(stdout);
      return;
    }
    reject(new Error(`${command} ${args.join(" ")} failed: ${stderr || stdout}`));
  });
  return promise;
}