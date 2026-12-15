import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { copyDir, pathExists, writeReadyMarker } from "./fs.js";
import { withLock } from "./lock.js";
import { loadManifest } from "./manifest.js";
import {
  generationDir,
  generationReadyPath,
  generationsDir,
  legacyActiveDir,
  legacyPendingDir,
  legacyPendingReadyPath,
  lockPath,
  pluginRoot,
  workDir,
} from "./paths.js";
import { addPackage, ensureHostSdkPeerRule, initPluginWorkspace, removePackage, updatePackage } from "./pnpm.js";
import { assertSafePackageArg, redactSource } from "./source.js";
import { readState, writeState, type InstalledPluginRecord } from "./state.js";

export type PluginManagerOptions = {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
};

export type ListedPlugin = InstalledPluginRecord & {
  /**
   * `pending` survives only for data directories migrated from the pre-hot-swap
   * layout that still hold an unapplied `plugins/pending/` tree.
   */
  status: "active" | "pending";
};

export type WorkspaceScanError = {
  name: string;
  error: string;
};

const GENERATION_GRACE_MS = 10 * 60_000;

export class PluginManager {
  readonly dataDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private initialized = false;

  constructor(options: PluginManagerOptions) {
    this.dataDir = options.dataDir;
    this.env = options.env ?? process.env;
  }

  async add(source: string): Promise<ListedPlugin[]> {
    const safeSource = assertSafePackageArg(source, "source");
    return this.mutate((work) => addPackage(work, safeSource, this.env), { source: safeSource });
  }

  async update(name: string): Promise<ListedPlugin[]> {
    const safeName = assertSafePackageArg(name, "name");
    return this.mutate((work) => updatePackage(work, safeName, this.env), { name: safeName });
  }

  async remove(name: string): Promise<ListedPlugin[]> {
    const safeName = assertSafePackageArg(name, "name");
    return this.mutate((work) => removePackage(work, safeName, this.env), { name: safeName });
  }

  /**
   * Migrates the pre-hot-swap layout into the first generation and drops
   * generations nothing references any more. Safe to call repeatedly.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await mkdir(pluginRoot(this.dataDir), { recursive: true });
    await withLock(lockPath(this.dataDir), async () => {
      await this.migrateLegacyLayout();
      await this.pruneGenerationsLocked(new Set());
    });
    this.initialized = true;
  }

  async activeGeneration(): Promise<string | null> {
    return (await readState(this.dataDir)).activeGeneration;
  }

  async list(): Promise<ListedPlugin[]> {
    await this.initialize();
    return withLock(lockPath(this.dataDir), () => this.readListed());
  }

  /**
   * Records for one generation without throwing on a broken package, so a
   * single invalid plugin cannot block loading the rest.
   */
  async generationRecords(
    generation: string | null,
  ): Promise<{ records: InstalledPluginRecord[]; errors: WorkspaceScanError[] }> {
    if (!generation) {
      return { records: [], errors: [] };
    }
    const state = await readState(this.dataDir);
    return this.scan(generationDir(this.dataDir, generation), state.plugins);
  }

  /**
   * Deletes generations outside `keep` (plus the committed one) once they are
   * older than the grace window, so in-flight and cached imports still resolve.
   */
  async pruneGenerations(keep: Array<string | null>): Promise<void> {
    const retained = new Set(keep.filter((generation): generation is string => Boolean(generation)));
    await withLock(lockPath(this.dataDir), async () => {
      await this.pruneGenerationsLocked(retained);
    });
  }

  private async mutate(
    op: (work: string) => Promise<void>,
    extra: { source?: string; name?: string },
  ): Promise<ListedPlugin[]> {
    await this.initialize();
    return withLock(lockPath(this.dataDir), async () => {
      const previous = await readState(this.dataDir);
      const work = workDir(this.dataDir);
      await rm(work, { recursive: true, force: true });
      try {
        await this.stageWork(work, previous.activeGeneration);
        await op(work);
        const plugins = await this.scanWorkspace(work, previous.plugins, extra.source);
        await writeReadyMarker(generationReadyPath(work));
        const generation = newGenerationId();
        await mkdir(generationsDir(this.dataDir), { recursive: true });
        await rename(work, generationDir(this.dataDir, generation));
        // The commit point: state flips to the new generation only after its
        // tree is complete, so a crash or failure leaves the old one live.
        await writeState(this.dataDir, { version: 1, activeGeneration: generation, plugins, pending: null });
      } catch (error) {
        await rm(work, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }

      return this.readListed();
    });
  }

  private async stageWork(work: string, generation: string | null): Promise<void> {
    const base = generation ? generationDir(this.dataDir, generation) : null;
    if (base && (await pathExists(join(base, "package.json")))) {
      await copyDir(base, work);
      await rm(generationReadyPath(work), { force: true });
      await ensureHostSdkPeerRule(work);
      return;
    }
    await initPluginWorkspace(work);
  }

  private async readListed(): Promise<ListedPlugin[]> {
    const state = await readState(this.dataDir);
    try {
      const { records } = await this.generationRecords(state.activeGeneration);
      return records.map((plugin) => ({ ...plugin, status: "active" }));
    } catch {
      // A generation that cannot be scanned must still render in the admin
      // console; the runtime keeps serving the last generation that loaded.
      return state.plugins.map((plugin) => ({ ...plugin, status: "active" }));
    }
  }

  private async migrateLegacyLayout(): Promise<void> {
    const state = await readState(this.dataDir);
    let active = state.activeGeneration;
    let plugins = state.plugins;
    let migrated = false;

    const legacyActive = legacyActiveDir(this.dataDir);
    if (!active && (await pathExists(join(legacyActive, "package.json")))) {
      active = newGenerationId();
      await rename(legacyActive, await this.ensureGenerationTarget(active));
      migrated = true;
    }

    if (await pathExists(legacyPendingReadyPath(this.dataDir))) {
      const staged = legacyPendingDir(this.dataDir);
      const next = newGenerationId();
      const target = await this.ensureGenerationTarget(next);
      await rename(staged, target);
      plugins =
        state.pending?.ready && state.pending.plugins.length > 0
          ? state.pending.plugins
          : (await this.scan(target, state.pending?.plugins ?? state.plugins)).records;
      active = next;
      migrated = true;
    }

    await rm(legacyPendingDir(this.dataDir), { recursive: true, force: true }).catch(() => undefined);
    await rm(workDir(this.dataDir), { recursive: true, force: true }).catch(() => undefined);

    if (migrated || state.pending) {
      await writeState(this.dataDir, { version: 1, activeGeneration: active, plugins, pending: null });
    }
  }

  private async ensureGenerationTarget(generation: string): Promise<string> {
    await mkdir(generationsDir(this.dataDir), { recursive: true });
    return generationDir(this.dataDir, generation);
  }

  private async pruneGenerationsLocked(retained: Set<string>): Promise<void> {
    const state = await readState(this.dataDir);
    if (state.activeGeneration) {
      retained.add(state.activeGeneration);
    }
    const root = generationsDir(this.dataDir);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return;
      }
      throw error;
    }
    const threshold = Date.now() - GENERATION_GRACE_MS;
    for (const entry of entries) {
      if (retained.has(entry.name)) {
        continue;
      }
      const path = join(root, entry.name);
      const info = await stat(path).catch(() => null);
      if (!info || info.mtimeMs > threshold) {
        continue;
      }
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async scanWorkspace(
    workspaceDir: string,
    known: InstalledPluginRecord[] = [],
    addedSource?: string,
  ): Promise<InstalledPluginRecord[]> {
    const { records, errors } = await this.scan(workspaceDir, known, addedSource);
    if (errors.length > 0) {
      throw new Error(
        `invalid plugin install: ${errors.map((error) => `${error.name}: ${error.error}`).join("; ")}`,
      );
    }
    return records;
  }

  private async scan(
    workspaceDir: string,
    known: InstalledPluginRecord[] = [],
    addedSource?: string,
  ): Promise<{ records: InstalledPluginRecord[]; errors: WorkspaceScanError[] }> {
    const names = await readWorkspaceDependencies(workspaceDir);
    const previousByName = new Map(known.map((plugin) => [plugin.name, plugin]));
    const records: InstalledPluginRecord[] = [];
    const errors: WorkspaceScanError[] = [];

    for (const name of names) {
      const packageDir = join(workspaceDir, "node_modules", name);
      try {
        const manifest = await loadManifest(packageDir);
        if (!manifest.entry) {
          errors.push({ name, error: "missing viate.entry" });
          continue;
        }
        const prior = previousByName.get(manifest.name);
        records.push({
          name: manifest.name,
          version: manifest.version,
          source: redactSource(prior?.source ?? addedSource ?? name),
          id: manifest.id,
        });
      } catch (error) {
        errors.push({ name, error: error instanceof Error ? error.message : String(error) });
      }
    }

    return { records: records.sort((a, b) => a.name.localeCompare(b.name)), errors };
  }
}

function newGenerationId(): string {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

async function readWorkspaceDependencies(workspaceDir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(workspaceDir, "package.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || !("dependencies" in parsed) || !parsed.dependencies) {
      return [];
    }
    if (typeof parsed.dependencies !== "object") {
      return [];
    }
    return Object.keys(parsed.dependencies).sort();
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}