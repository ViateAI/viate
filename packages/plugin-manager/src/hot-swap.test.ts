import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import { loadActivePlugins } from "./loader.js";
import { PluginManager } from "./manager.js";
import { generationDir, generationsDir, legacyActiveDir, legacyPendingDir, statePath } from "./paths.js";
import { readState, type PluginState } from "./state.js";

const FIXTURES = join(fileURLToPath(new URL("../test/fixtures", import.meta.url)));

describe("plugin hot swap", { timeout: 180_000 }, () => {
  it("reloads an updated plugin and its submodules inside one process", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-hot-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-hot-pack-"));
    try {
      const manager = new PluginManager({ dataDir });
      await manager.add(await packFixture("versioned-plugin-v1", packDir));
      const v1 = await loadActivePlugins(manager);
      assert.equal(v1.plugins.length, 1);
      assert.equal(v1.plugins[0]?.version, "1.0.0");
      assert.equal(await markerOf(v1.plugins[0]!.provider), "v1");

      // A different tarball, same package name: pnpm rewrites the dependency
      // and the manager commits a brand new generation directory.
      await manager.add(await packFixture("versioned-plugin-v2", packDir));
      const v2 = await loadActivePlugins(manager);
      assert.notEqual(v2.generation, v1.generation);
      assert.equal(v2.plugins[0]?.version, "2.0.0");
      assert.equal(await markerOf(v2.plugins[0]!.provider), "v2");

      await manager.remove("@viate-test/versioned-plugin");
      const removed = await loadActivePlugins(manager);
      assert.equal(removed.plugins.length, 0);
      assert.deepEqual(removed.failures, []);

      await manager.add(await packFixture("versioned-plugin-v1", packDir));
      const restored = await loadActivePlugins(manager);
      assert.equal(restored.plugins[0]?.version, "1.0.0");
      assert.equal(await markerOf(restored.plugins[0]!.provider), "v1");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("migrates a pre-hot-swap active directory into the first generation", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-migrate-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-migrate-pack-"));
    try {
      const seeded = new PluginManager({ dataDir });
      await seeded.add(await packFixture("versioned-plugin-v1", packDir));
      const state = await readState(dataDir);
      const generation = state.activeGeneration!;
      await mkdir(legacyActiveDir(dataDir), { recursive: true });
      await rename(generationDir(dataDir, generation), legacyActiveDir(dataDir));
      await rm(generationsDir(dataDir), { recursive: true, force: true });
      await writeFile(
        statePath(dataDir),
        `${JSON.stringify({ version: 1, plugins: state.plugins, pending: null })}\n`,
      );

      const manager = new PluginManager({ dataDir });
      const loaded = await loadActivePlugins(manager);
      assert.ok(loaded.generation);
      assert.equal(loaded.plugins[0]?.id, "fixture-versioned");
      assert.equal(await markerOf(loaded.plugins[0]!.provider), "v1");
      assert.equal((await readState(dataDir)).activeGeneration, loaded.generation);
      assert.equal(await exists(legacyActiveDir(dataDir)), false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("applies a staged legacy pending tree as the committed generation", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-migrate-pending-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-migrate-pending-pack-"));
    try {
      const seeded = new PluginManager({ dataDir });
      await seeded.add(await packFixture("versioned-plugin-v1", packDir));
      const v1State = await readState(dataDir);
      const v1Generation = v1State.activeGeneration!;
      await seeded.add(await packFixture("versioned-plugin-v2", packDir));
      const v2State = await readState(dataDir);
      const v2Generation = v2State.activeGeneration!;

      await mkdir(legacyActiveDir(dataDir), { recursive: true });
      await mkdir(legacyPendingDir(dataDir), { recursive: true });
      await rename(generationDir(dataDir, v1Generation), legacyActiveDir(dataDir));
      await rename(generationDir(dataDir, v2Generation), legacyPendingDir(dataDir));
      await rm(generationsDir(dataDir), { recursive: true, force: true });
      await writeFile(join(legacyPendingDir(dataDir), ".viate-ready"), "ready\n");
      const legacyState: PluginState = {
        version: 1,
        activeGeneration: null,
        plugins: v1State.plugins,
        pending: {
          action: "add",
          startedAt: new Date().toISOString(),
          ready: true,
          plugins: v2State.plugins,
        },
      };
      await writeFile(statePath(dataDir), `${JSON.stringify(legacyState)}\n`);

      const manager = new PluginManager({ dataDir });
      const loaded = await loadActivePlugins(manager);
      assert.equal(loaded.plugins[0]?.version, "2.0.0");
      assert.equal(await markerOf(loaded.plugins[0]!.provider), "v2");
      const migrated = await readState(dataDir);
      assert.equal(migrated.activeGeneration, loaded.generation);
      assert.equal(migrated.pending, null);
      assert.equal(await exists(legacyPendingDir(dataDir)), false);
      assert.equal(await exists(generationDir(dataDir, v1Generation)), false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("keeps listing plugins when the committed generation cannot be scanned", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-broken-gen-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-broken-gen-pack-"));
    try {
      const manager = new PluginManager({ dataDir });
      await manager.add(await packFixture("versioned-plugin-v1", packDir));
      const state = await readState(dataDir);
      await writeFile(join(generationDir(dataDir, state.activeGeneration!), "package.json"), "not json\n");

      // The admin page still has to render, so listing falls back to state.json
      // while the runtime keeps serving the last generation that loaded.
      assert.deepEqual(
        (await manager.list()).map((plugin) => ({
          name: plugin.name,
          version: plugin.version,
          status: plugin.status,
        })),
        [{ name: "@viate-test/versioned-plugin", version: "1.0.0", status: "active" }],
      );
      await assert.rejects(() => loadActivePlugins(manager));
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("prunes generations past the grace window at startup", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-prune-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-prune-pack-"));
    try {
      const seeded = new PluginManager({ dataDir });
      await seeded.add(await packFixture("versioned-plugin-v1", packDir));
      const first = (await readState(dataDir)).activeGeneration!;
      await seeded.add(await packFixture("versioned-plugin-v2", packDir));
      const second = (await readState(dataDir)).activeGeneration!;
      const old = new Date(Date.now() - 60 * 60_000);
      await utimes(generationDir(dataDir, first), old, old);

      const manager = new PluginManager({ dataDir });
      await manager.initialize();

      assert.deepEqual(await readdir(generationsDir(dataDir)), [second]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });
});

async function markerOf(provider: ProviderHandler) {
  assert.ok(provider.chatCompletions, "provider exposes chatCompletions");
  const exchange = await provider.chatCompletions(
    { body: {}, headers: {} },
    { connectionId: "conn", providerId: provider.id, credentials: {}, settings: {} },
  );
  return exchange.upstreamModel;
}

async function packFixture(name: string, destDir: string): Promise<string> {
  const result = await run("npm", ["pack", "--pack-destination", destDir], join(FIXTURES, name));
  const fileName = result.trim().split("\n").at(-1);
  if (!fileName) {
    throw new Error("npm pack produced no tarball name");
  }
  return join(destDir, fileName);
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

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}