import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { PluginManager } from "./manager.js";
import { generationDir, generationsDir } from "./paths.js";
import { readState } from "./state.js";

const FIXTURES = join(fileURLToPath(new URL("../test/fixtures", import.meta.url)));

describe("PluginManager tarball lifecycle", { timeout: 120_000 }, () => {
  it("commits an install into a generation that is live without a restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-plugins-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-pack-"));
    try {
      const tarball = await packFixture("ok-plugin", packDir);
      const manager = new PluginManager({ dataDir });

      const afterAdd = await manager.add(tarball);
      assert.equal(afterAdd.length, 1);
      assert.equal(afterAdd[0]?.name, "@viate-test/ok-plugin");
      assert.equal(afterAdd[0]?.version, "1.0.0");
      assert.equal(afterAdd[0]?.id, "fixture-ok");
      assert.equal(afterAdd[0]?.source, tarball);
      assert.equal(afterAdd[0]?.status, "active");

      const state = await readState(dataDir);
      assert.ok(state.activeGeneration);
      assert.equal(state.pending, null);
      const packageDir = join(
        generationDir(dataDir, state.activeGeneration!),
        "node_modules",
        "@viate-test",
        "ok-plugin",
      );
      assert.equal(await exists(packageDir), true);
      assert.equal(await exists(join(packageDir, "SCRIPT_RAN")), false);
      assert.deepEqual(await readdir(generationsDir(dataDir)), [state.activeGeneration]);

      assert.deepEqual(
        (await manager.list()).map((plugin) => ({ name: plugin.name, status: plugin.status })),
        [{ name: "@viate-test/ok-plugin", status: "active" }],
      );

      const afterRemove = await manager.remove("@viate-test/ok-plugin");
      assert.equal(afterRemove.length, 0);
      const emptied = await readState(dataDir);
      assert.notEqual(emptied.activeGeneration, state.activeGeneration);
      assert.deepEqual(await manager.list(), []);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("keeps the committed generation and state when add fails", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-plugins-fail-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-pack-fail-"));
    try {
      const tarball = await packFixture("ok-plugin", packDir);
      const manager = new PluginManager({ dataDir });
      await manager.add(tarball);
      const before = await readState(dataDir);
      assert.equal((await manager.list()).length, 1);

      await assert.rejects(() => manager.add(join(packDir, "missing-package.tgz")));

      const after = await readState(dataDir);
      assert.equal(after.activeGeneration, before.activeGeneration);
      assert.deepEqual(after.plugins, before.plugins);
      const listed = await manager.list();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.status, "active");
      assert.equal(
        await exists(join(generationDir(dataDir, before.activeGeneration!), "node_modules", "@viate-test", "ok-plugin")),
        true,
      );
      assert.deepEqual(await readdir(generationsDir(dataDir)), [before.activeGeneration]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("rejects a tarball without viate.entry and leaves the committed generation", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-plugins-noentry-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-pack-noentry-"));
    try {
      const manager = new PluginManager({ dataDir });
      await manager.add(await packFixture("ok-plugin", packDir));
      const before = await readState(dataDir);

      const invalid = await packFixture("no-entry-plugin", packDir);
      await assert.rejects(() => manager.add(invalid), /missing viate.entry/);

      assert.equal((await readState(dataDir)).activeGeneration, before.activeGeneration);
      const listed = await manager.list();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.name, "@viate-test/ok-plugin");
      assert.equal(listed[0]?.status, "active");
      assert.deepEqual(await readdir(generationsDir(dataDir)), [before.activeGeneration]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });

  it("rejects leading-dash sources without spawning the installer", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-plugins-dash-"));
    try {
      const manager = new PluginManager({ dataDir });
      await assert.rejects(() => manager.add("--reporter=json"), /must not start with "-"/);
      await assert.rejects(() => manager.remove("-rf"), /must not start with "-"/);
      await assert.rejects(() => manager.update("--config.ignore-scripts=false"), /must not start with "-"/);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("installs a tarball that peers on @viateai/sdk without fetching the SDK", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-plugins-sdk-"));
    const packDir = await mkdtemp(join(tmpdir(), "viate-pack-sdk-"));
    try {
      const tarball = await packFixture("sdk-plugin", packDir);
      const manager = new PluginManager({ dataDir });
      const afterAdd = await manager.add(tarball);
      assert.equal(afterAdd.length, 1);
      assert.equal(afterAdd[0]?.id, "fixture-sdk");
      assert.equal(afterAdd[0]?.status, "active");
      const state = await readState(dataDir);
      assert.equal(
        await exists(join(generationDir(dataDir, state.activeGeneration!), "node_modules", "@viateai", "sdk")),
        false,
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(packDir, { recursive: true, force: true });
    }
  });
});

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