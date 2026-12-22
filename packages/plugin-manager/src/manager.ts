import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { copyDir, pathExists, writeReadyMarker } from "./fs.js";
import {
  buildAndPackGitPlugin,
  cleanupStaleGitBuilds,
  gitBuildPrefix,
  prunePackedTarballs,
  resolveGitSource,
  type ParsedGitSource,
} from "./git.js";
import { withLock } from "./lock.js";
import { assertValidPluginEntry, loadManifest } from "./manifest.js";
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
import { readState, writeState, type InstalledPluginGit, type InstalledPluginRecord, type PluginState } from "./state.js";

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

type MutationTarget = {
  name?: string;
  source: string;
  git?: InstalledPluginGit;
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
    const gitSpec = await resolveGitSource(safeSource);
    return this.mutate(async (work) => {
      if (gitSpec) {
        return this.installFromGit(work, gitSpec);
      }
      const beforeDeps = await readWorkspaceDependencyMap(work);
      await addPackage(work, safeSource, this.env);
      await prunePackedTarballs(work);
      const afterDeps = await readWorkspaceDependencyMap(work);
      const changedName = detectChangedDependency(beforeDeps, afterDeps, safeSource);
      return {
        name: changedName,
        source: redactSource(safeSource),
        git: undefined,
      };
    });
  }

  async update(name: string): Promise<ListedPlugin[]> {
    const safeName = assertSafePackageArg(name, "name");
    return this.mutate(async (work, previous) => {
      const existing = previous.plugins.find((plugin) => plugin.name === safeName);
      if (existing?.git) {
        const gitSpec: ParsedGitSource = {
          cloneUrl: existing.git.url,
          redactedUrl: existing.git.url,
          displaySource: existing.source,
          ref: existing.git.ref,
          subdir: existing.git.subdir,
          secrets: [],
        };
        return this.installFromGit(work, gitSpec, safeName);
      }
      await updatePackage(work, safeName, this.env);
      await prunePackedTarballs(work);
      return undefined;
    });
  }

  async remove(name: string): Promise<ListedPlugin[]> {
    const safeName = assertSafePackageArg(name, "name");
    return this.mutate(async (work) => {
      await removePackage(work, safeName, this.env);
      await prunePackedTarballs(work);
      return undefined;
    });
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
      await cleanupStaleGitBuilds(this.dataDir);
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

  private async installFromGit(
    work: string,
    gitSpec: ParsedGitSource,
    expectedName?: string,
  ): Promise<MutationTarget> {
    await mkdir(pluginRoot(this.dataDir), { recursive: true });
    const buildRoot = await mkdtemp(join(pluginRoot(this.dataDir), gitBuildPrefix()));
    try {
      const packed = await buildAndPackGitPlugin(gitSpec, work, buildRoot, this.env);
      if (expectedName && packed.packageName !== expectedName) {
        throw new Error(
          `git repository package name "${packed.packageName}" does not match installed plugin "${expectedName}"`,
        );
      }
      await addPackage(work, packed.packedRelativeSpec, this.env);
      await prunePackedTarballs(work);
      return {
        name: packed.packageName,
        source: gitSpec.displaySource,
        git: packed.git,
      };
    } finally {
      await rm(buildRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async mutate(
    op: (work: string, previous: PluginState) => Promise<MutationTarget | undefined>,
  ): Promise<ListedPlugin[]> {
    await this.initialize();
    return withLock(lockPath(this.dataDir), async () => {
      const previous = await readState(this.dataDir);
      const work = workDir(this.dataDir);
      await rm(work, { recursive: true, force: true });
      try {
        await this.stageWork(work, previous.activeGeneration);
        const target = await op(work, previous);
        const plugins = await this.scanWorkspace(work, previous.plugins, target);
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
    target?: MutationTarget,
  ): Promise<InstalledPluginRecord[]> {
    const { records, errors } = await this.scan(workspaceDir, known, target);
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
    target?: MutationTarget,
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
        await assertValidPluginEntry(packageDir, manifest.entry);
        const prior = previousByName.get(manifest.name);
        const isTarget = Boolean(target && (target.name === manifest.name || (!target.name && !prior)));
        const source = redactSource(isTarget ? target!.source : (prior?.source ?? name));
        const git = isTarget ? target!.git : prior?.git;
        records.push({
          name: manifest.name,
          version: manifest.version,
          source,
          id: manifest.id,
          ...(git ? { git } : {}),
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

async function readWorkspaceDependencyMap(workspaceDir: string): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(workspaceDir, "package.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || !("dependencies" in parsed) || !parsed.dependencies) {
      return {};
    }
    if (typeof parsed.dependencies !== "object") {
      return {};
    }
    const deps: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.dependencies as Record<string, unknown>)) {
      if (typeof value === "string") {
        deps[key] = value;
      }
    }
    return deps;
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return {};
    }
    throw error;
  }
}

async function readWorkspaceDependencies(workspaceDir: string): Promise<string[]> {
  return Object.keys(await readWorkspaceDependencyMap(workspaceDir)).sort();
}

function detectChangedDependency(
  before: Record<string, string>,
  after: Record<string, string>,
  source: string,
): string | undefined {
  for (const name of Object.keys(after)) {
    if (!(name in before)) {
      return name;
    }
  }
  for (const [name, spec] of Object.entries(after)) {
    if (before[name] !== spec) {
      return name;
    }
  }
  const inferred = inferPackageNameFromSpec(source);
  if (inferred && inferred in after) {
    return inferred;
  }
  return undefined;
}

function inferPackageNameFromSpec(source: string): string | undefined {
  const trimmed = source.trim();
  if (!trimmed || trimmed.includes("://") || trimmed.startsWith(".") || trimmed.startsWith("/")) {
    return undefined;
  }
  if (trimmed.startsWith("@")) {
    const secondAt = trimmed.indexOf("@", 1);
    return secondAt === -1 ? trimmed : trimmed.slice(0, secondAt);
  }
  const at = trimmed.indexOf("@");
  return at === -1 ? trimmed : trimmed.slice(0, at);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}