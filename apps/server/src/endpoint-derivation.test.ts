import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { spawn } from "node:child_process";
import type { ListedPlugin } from "@viateai/plugin-manager";
import { PluginManager } from "@viateai/plugin-manager";
import type { HttpExchange, ProviderHandler } from "@viateai/sdk";
import type { PluginOperator } from "./admin.js";
import { buildApp, createApp, registerApp, type App } from "./app.js";
import { deriveDefaultEndpointTypes } from "./endpoints.js";
import { PluginRuntime } from "./plugin-runtime.js";
import { AdminStore } from "./store.js";
import { issueClient, seedTestAdmin, testAdminAccount, zeroModelPrices } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

const okExchange = async (): Promise<HttpExchange> => ({ status: 200, headers: {}, body: null });

describe("deriveDefaultEndpointTypes", () => {
  it("returns empty when provider is missing", () => {
    assert.deepEqual(deriveDefaultEndpointTypes(undefined), []);
  });

  it("derives chatCompletions-only provider as openai", () => {
    const provider: ProviderHandler = { id: "qwenwork", chatCompletions: okExchange };
    assert.deepEqual(deriveDefaultEndpointTypes(provider), ["openai"]);
  });

  it("derives chatCompletions, responses, and interactions in public order", () => {
    const provider: ProviderHandler = {
      id: "google-ai-ultra",
      interactions: okExchange,
      responses: okExchange,
      chatCompletions: okExchange,
    };
    assert.deepEqual(deriveDefaultEndpointTypes(provider), [
      "openai",
      "openai-response",
      "google-interactions",
    ]);
  });

  it("does not derive responses from responsesCompact alone", () => {
    const provider: ProviderHandler = { id: "compact-only", responsesCompact: okExchange };
    assert.deepEqual(deriveDefaultEndpointTypes(provider), []);
  });

  it("keeps only general reasoning endpoints for mixed providers", () => {
    const provider: ProviderHandler = {
      id: "mixed",
      chatCompletions: okExchange,
      responses: okExchange,
      embeddings: okExchange,
      imageGenerations: okExchange,
      imageEdits: okExchange,
      audioTranscriptions: okExchange,
      audioSpeech: okExchange,
      videoGenerations: okExchange,
      videoEdits: okExchange,
      videoExtensions: okExchange,
      videoResult: okExchange,
    };
    assert.deepEqual(deriveDefaultEndpointTypes(provider), ["openai", "openai-response"]);

    const interactionsAndMedia: ProviderHandler = {
      id: "interactions-media",
      interactions: okExchange,
      imageGenerations: okExchange,
      audioSpeech: okExchange,
      videoResult: okExchange,
    };
    assert.deepEqual(deriveDefaultEndpointTypes(interactionsAndMedia), ["google-interactions"]);
  });

  it("falls back to embedding and multimedia endpoints only when no general reasoning capability exists", () => {
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "embed-only", embeddings: okExchange }), ["openai-embedding"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "img", imageGenerations: okExchange }), ["openai-image"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "img-edit", imageEdits: okExchange }), ["openai-image"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "stt", audioTranscriptions: okExchange }), ["openai-audio"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "tts", audioSpeech: okExchange }), ["openai-audio"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "vid-gen", videoGenerations: okExchange }), ["openai-video"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "vid-edit", videoEdits: okExchange }), ["openai-video"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "vid-ext", videoExtensions: okExchange }), ["openai-video"]);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "vid-res", videoResult: okExchange }), ["openai-video"]);
    assert.deepEqual(
      deriveDefaultEndpointTypes({
        id: "multi-media",
        videoGenerations: okExchange,
        audioSpeech: okExchange,
        imageEdits: okExchange,
      }),
      ["openai-image", "openai-audio", "openai-video"],
    );
  });

  it("returns empty for providers with no mappable public endpoint capabilities", () => {
    const provider: ProviderHandler = {
      id: "list-only",
      async listModels() {
        return { object: "list", data: [] };
      },
    };
    assert.deepEqual(deriveDefaultEndpointTypes(provider), []);
    assert.deepEqual(deriveDefaultEndpointTypes({ id: "empty" }), []);
  });
});

describe("dynamic advertised endpoint storage and admin API", () => {
  it("returns empty when no resolver is bound or stored row JSON is corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-derive-store-"));
    const store = await AdminStore.open(dir);
    try {
      assert.deepEqual(store.getAdvertisedEndpointTypes("unloaded"), []);
      assert.equal(store.hasExplicitAdvertisedEndpointTypes("unloaded"), false);

      store.setAdvertisedEndpointTypes("corrupt", ["openai"]);
      assert.equal(store.hasExplicitAdvertisedEndpointTypes("corrupt"), true);

      const db = new DatabaseSync(join(dir, "viate.sqlite"));
      db.prepare("UPDATE provider_advertised_endpoints SET endpoint_types = ? WHERE provider_id = ?").run(
        "{not-json",
        "corrupt",
      );
      db.close();

      assert.deepEqual(store.getAdvertisedEndpointTypes("corrupt"), []);
      assert.equal(store.hasExplicitAdvertisedEndpointTypes("corrupt"), true);

      store.clearAdvertisedEndpointTypes("corrupt");
      assert.equal(store.hasExplicitAdvertisedEndpointTypes("corrupt"), false);
      assert.deepEqual(store.getAdvertisedEndpointTypes("corrupt"), []);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("propagates auto-derived, overridden, and reset endpoints across admin, /v1/models, and portal channels", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viate-derive-api-"));
    const store = await AdminStore.open(dir);
    const admin = seedTestAdmin(store);
    const user = store.createUser({ email: "member@example.com", name: "Member", password: "password1" });
    const channel = store.createChannel({ name: "All", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(user.id, [channel.id]);
    const key = issueClient(store, "derive");

    const listed: ListedPlugin[] = [
      { name: "@viate-test/qwenwork", version: "1.0.0", source: "local", id: "qwenwork", status: "active" },
      { name: "@viate-test/ultra", version: "1.0.0", source: "local", id: "google-ai-ultra", status: "active" },
      { name: "@viate-test/embed", version: "1.0.0", source: "local", id: "embed-only", status: "active" },
      { name: "@viate-test/broken", version: "1.0.0", source: "local", id: "broken-id", status: "active" },
      { name: "@viate-test/no-id", version: "1.0.0", source: "local", id: null, status: "active" },
    ];
    const plugins: PluginOperator = {
      async list() {
        return listed;
      },
      async add() {
        return listed;
      },
      async update() {
        return listed;
      },
      async remove() {
        return listed;
      },
    };
    const providers: ProviderHandler[] = [
      { id: "qwenwork", chatCompletions: okExchange },
      {
        id: "google-ai-ultra",
        chatCompletions: okExchange,
        responses: okExchange,
        interactions: okExchange,
        imageGenerations: okExchange,
      },
      { id: "embed-only", embeddings: okExchange },
    ];

    const c1 = store.createConnection("qwenwork");
    store.putCredentials(c1.id, { token: "a" }, "qwenwork");
    store.replaceConnectionModels(c1.id, [{ id: "minimax-m3" }]);
    store.setActive(c1.id, true);

    const c2 = store.createConnection("google-ai-ultra");
    store.putCredentials(c2.id, { token: "b" }, "ultra");
    store.replaceConnectionModels(c2.id, [{ id: "gemini-3" }]);
    store.setActive(c2.id, true);

    const app = await buildApp({
      logger: false,
      pluginManager: plugins,
      store,
      providers,
      pluginFailures: [{ name: "@viate-test/broken", error: "boom" }],
      modelPrices: zeroModelPrices,
    });
    try {
      const adminSession = await login(app, testAdminAccount.email, "correct-horse");
      const memberSession = await login(app, "member@example.com", "password1");

      const listRes = await authed(app, adminSession, { method: "GET", url: "/api/admin/plugins" });
      assert.equal(listRes.statusCode, 200);
      const pluginMap = new Map(
        (listRes.json().plugins as Array<{ id: string | null; name: string; advertisedEndpointTypes: string[]; advertisedEndpointTypesOverridden: boolean }>).map(
          (p) => [p.name, p],
        ),
      );
      assert.deepEqual(pluginMap.get("@viate-test/qwenwork")?.advertisedEndpointTypes, ["openai"]);
      assert.equal(pluginMap.get("@viate-test/qwenwork")?.advertisedEndpointTypesOverridden, false);
      assert.deepEqual(pluginMap.get("@viate-test/ultra")?.advertisedEndpointTypes, [
        "openai",
        "openai-response",
        "google-interactions",
      ]);
      assert.equal(pluginMap.get("@viate-test/ultra")?.advertisedEndpointTypesOverridden, false);
      assert.deepEqual(pluginMap.get("@viate-test/embed")?.advertisedEndpointTypes, ["openai-embedding"]);
      assert.equal(pluginMap.get("@viate-test/embed")?.advertisedEndpointTypesOverridden, false);
      assert.deepEqual(pluginMap.get("@viate-test/broken")?.advertisedEndpointTypes, []);
      assert.equal(pluginMap.get("@viate-test/broken")?.advertisedEndpointTypesOverridden, false);
      assert.deepEqual(pluginMap.get("@viate-test/no-id")?.advertisedEndpointTypes, []);
      assert.equal(pluginMap.get("@viate-test/no-id")?.advertisedEndpointTypesOverridden, false);

      // /v1/models reflects auto-derived endpoints
      const modelsBefore = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${key.secret}` },
      });
      assert.equal(modelsBefore.statusCode, 200);
      const beforeById = new Map(
        (modelsBefore.json().data as Array<{ id: string; supported_endpoint_types: string[] }>).map((m) => [
          m.id,
          m.supported_endpoint_types,
        ]),
      );
      assert.deepEqual(beforeById.get("minimax-m3"), ["openai"]);
      assert.deepEqual(beforeById.get("gemini-3"), ["openai", "openai-response", "google-interactions"]);

      // /api/portal/channels reflects auto-derived endpoints
      const portalBefore = await authed(app, memberSession, { method: "GET", url: "/api/portal/channels" });
      assert.equal(portalBefore.statusCode, 200);
      const portalModelsBefore = new Map(
        (portalBefore.json().channels[0].models as Array<{ id: string; endpoints: string[] }>).map((m) => [
          m.id,
          m.endpoints,
        ]),
      );
      assert.deepEqual(portalModelsBefore.get("minimax-m3"), ["openai"]);
      assert.deepEqual(portalModelsBefore.get("gemini-3"), ["openai", "openai-response", "google-interactions"]);

      // Explicit override (including empty list) wins everywhere
      const setOverride = await authed(app, adminSession, {
        method: "PUT",
        url: "/api/admin/providers/google-ai-ultra/advertised-endpoints",
        payload: { advertisedEndpointTypes: ["google-interactions"] },
      });
      assert.equal(setOverride.statusCode, 200);
      const ultraAfterSet = (setOverride.json().plugins as Array<{ id: string | null; advertisedEndpointTypes: string[]; advertisedEndpointTypesOverridden: boolean }>).find(
        (p) => p.id === "google-ai-ultra",
      );
      assert.deepEqual(ultraAfterSet?.advertisedEndpointTypes, ["google-interactions"]);
      assert.equal(ultraAfterSet?.advertisedEndpointTypesOverridden, true);

      const setEmpty = await authed(app, adminSession, {
        method: "PUT",
        url: "/api/admin/providers/qwenwork/advertised-endpoints",
        payload: { advertisedEndpointTypes: [] },
      });
      assert.equal(setEmpty.statusCode, 200);
      const qwenAfterEmpty = (setEmpty.json().plugins as Array<{ id: string | null; advertisedEndpointTypes: string[]; advertisedEndpointTypesOverridden: boolean }>).find(
        (p) => p.id === "qwenwork",
      );
      assert.deepEqual(qwenAfterEmpty?.advertisedEndpointTypes, []);
      assert.equal(qwenAfterEmpty?.advertisedEndpointTypesOverridden, true);

      // DELETE without CSRF must fail
      const noCsrf = await app.inject({
        method: "DELETE",
        url: "/api/admin/providers/google-ai-ultra/advertised-endpoints",
        headers: { ...originHeaders(), cookie: adminSession.cookie },
      });
      assert.equal(noCsrf.statusCode, 403);

      // DELETE unknown unloaded provider with no override returns 404
      const missingDelete = await authed(app, adminSession, {
        method: "DELETE",
        url: "/api/admin/providers/never-existed/advertised-endpoints",
      });
      assert.equal(missingDelete.statusCode, 404);

      // Reset google-ai-ultra back to auto-derived
      const resetUltra = await authed(app, adminSession, {
        method: "DELETE",
        url: "/api/admin/providers/google-ai-ultra/advertised-endpoints",
      });
      assert.equal(resetUltra.statusCode, 200);
      const ultraAfterReset = (resetUltra.json().plugins as Array<{ id: string | null; advertisedEndpointTypes: string[]; advertisedEndpointTypesOverridden: boolean }>).find(
        (p) => p.id === "google-ai-ultra",
      );
      assert.deepEqual(ultraAfterReset?.advertisedEndpointTypes, [
        "openai",
        "openai-response",
        "google-interactions",
      ]);
      assert.equal(ultraAfterReset?.advertisedEndpointTypesOverridden, false);

      // Verify /v1/models and /api/portal/channels reflect reset + qwenwork empty override
      const modelsAfter = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${key.secret}` },
      });
      const afterById = new Map(
        (modelsAfter.json().data as Array<{ id: string; supported_endpoint_types: string[] }>).map((m) => [
          m.id,
          m.supported_endpoint_types,
        ]),
      );
      assert.deepEqual(afterById.get("minimax-m3"), []);
      assert.deepEqual(afterById.get("gemini-3"), ["openai", "openai-response", "google-interactions"]);

      const portalAfter = await authed(app, memberSession, { method: "GET", url: "/api/portal/channels" });
      const portalModelsAfter = new Map(
        (portalAfter.json().channels[0].models as Array<{ id: string; endpoints: string[] }>).map((m) => [
          m.id,
          m.endpoints,
        ]),
      );
      assert.deepEqual(portalModelsAfter.get("minimax-m3"), []);
      assert.deepEqual(portalModelsAfter.get("gemini-3"), ["openai", "openai-response", "google-interactions"]);

      // Keep unused variable check happy if needed
      assert.ok(admin.id);
    } finally {
      await app.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("hot-updates auto-derived endpoints on plugin reload without overwriting explicit overrides", { timeout: 120_000 }, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-derive-hot-"));
    const srcDir = await mkdtemp(join(tmpdir(), "viate-derive-src-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-derive-pack-"));
    const store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    const key = issueClient(store, "hot-derive");
    const manager = new PluginManager({ dataDir });
    const app = createApp({ logger: false });
    const runtime = new PluginRuntime({ manager, log: app.log });
    await runtime.reload();
    await registerApp(app, {
      pluginRuntime: runtime,
      pluginManager: manager,
      store,
      modelPrices: zeroModelPrices,
    });
    runtime.start();

    try {
      const session = await login(app, testAdminAccount.email, "correct-horse");

      const v1Dir = await writeTempPlugin(
        srcDir,
        "v1",
        "1.0.0",
        "chatCompletions: async () => ({ status: 200, headers: {}, body: null }),",
      );
      const v1Tgz = await packDirPlugin(v1Dir, packDir);
      const install1 = await authed(app, session, {
        method: "POST",
        url: "/api/admin/plugins/install",
        payload: { source: v1Tgz },
      });
      assert.equal(install1.statusCode, 200);
      assert.deepEqual(install1.json().plugins[0]?.advertisedEndpointTypes, ["openai"]);
      assert.equal(install1.json().plugins[0]?.advertisedEndpointTypesOverridden, false);

      const conn = store.createConnection("derive-hot");
      store.putCredentials(conn.id, { token: "t" }, "derive-hot");
      store.replaceConnectionModels(conn.id, [{ id: "hot-chat" }]);
      store.setActive(conn.id, true);

      const modelsV1 = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${key.secret}` },
      });
      assert.deepEqual(modelsV1.json().data[0]?.supported_endpoint_types, ["openai"]);

      // Upgrade plugin to add responses + interactions
      const v2Dir = await writeTempPlugin(
        srcDir,
        "v2",
        "2.0.0",
        `chatCompletions: async () => ({ status: 200, headers: {}, body: null }),
         responses: async () => ({ status: 200, headers: {}, body: null }),
         interactions: async () => ({ status: 200, headers: {}, body: null }),`,
      );
      const v2Tgz = await packDirPlugin(v2Dir, packDir);
      const install2 = await authed(app, session, {
        method: "POST",
        url: "/api/admin/plugins/install",
        payload: { source: v2Tgz },
      });
      assert.equal(install2.statusCode, 200);
      assert.deepEqual(install2.json().plugins[0]?.advertisedEndpointTypes, [
        "openai",
        "openai-response",
        "google-interactions",
      ]);
      assert.equal(install2.json().plugins[0]?.advertisedEndpointTypesOverridden, false);

      const modelsV2 = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${key.secret}` },
      });
      assert.deepEqual(modelsV2.json().data[0]?.supported_endpoint_types, [
        "openai",
        "openai-response",
        "google-interactions",
      ]);

      // Set explicit override, then install v3 -> override must be preserved
      const override = await authed(app, session, {
        method: "PUT",
        url: "/api/admin/providers/derive-hot/advertised-endpoints",
        payload: { advertisedEndpointTypes: ["google-interactions"] },
      });
      assert.equal(override.statusCode, 200);
      assert.equal(override.json().plugins[0]?.advertisedEndpointTypesOverridden, true);

      const v3Dir = await writeTempPlugin(
        srcDir,
        "v3",
        "3.0.0",
        "responses: async () => ({ status: 200, headers: {}, body: null }),",
      );
      const v3Tgz = await packDirPlugin(v3Dir, packDir);
      const install3 = await authed(app, session, {
        method: "POST",
        url: "/api/admin/plugins/install",
        payload: { source: v3Tgz },
      });
      assert.equal(install3.statusCode, 200);
      assert.deepEqual(install3.json().plugins[0]?.advertisedEndpointTypes, ["google-interactions"]);
      assert.equal(install3.json().plugins[0]?.advertisedEndpointTypesOverridden, true);

      // Reset to auto -> immediately reflects v3 (responses only)
      const reset = await authed(app, session, {
        method: "DELETE",
        url: "/api/admin/providers/derive-hot/advertised-endpoints",
      });
      assert.equal(reset.statusCode, 200);
      assert.deepEqual(reset.json().plugins[0]?.advertisedEndpointTypes, ["openai-response"]);
      assert.equal(reset.json().plugins[0]?.advertisedEndpointTypesOverridden, false);
    } finally {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(srcDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });
});

after(() => {
  // No shared resources.
});

async function writeTempPlugin(
  root: string,
  sub: string,
  version: string,
  methodsBody: string,
): Promise<string> {
  const dir = join(root, sub);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@viate-test/derive-hot",
      version,
      type: "module",
      viate: { id: "derive-hot", entry: "index.js" },
    }),
  );
  await writeFile(
    join(dir, "index.js"),
    `export const plugin = {
  id: "derive-hot",
  register(ctx) {
    ctx.registerProvider({
      id: "derive-hot",
      ${methodsBody}
    });
  },
};
export default plugin;\n`,
  );
  return dir;
}

async function packDirPlugin(dir: string, outDir: string): Promise<string> {
  const file = await new Promise<string>((resolve, reject) => {
    const child = spawn("npm", ["pack", "--pack-destination", outDir, dir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => {
      if (code === 0) {
        const name = stdout.trim().split("\n").pop()?.trim();
        if (name) resolve(join(outDir, name));
        else reject(new Error("npm pack did not output tarball name"));
      } else {
        reject(new Error(`npm pack failed (${code}): ${stderr}`));
      }
    });
  });
  return file;
}

type Session = { cookie: string; csrf: string };

async function login(app: App, email: string, password: string): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: originHeaders(),
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200);
  const setCookie = response.headers["set-cookie"];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = cookies.map((part) => String(part).split(";")[0]).join("; ");
  return { cookie, csrf: response.json().csrf as string };
}

async function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "POST" | "PUT" | "DELETE"; url: string; payload?: Record<string, unknown> },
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
