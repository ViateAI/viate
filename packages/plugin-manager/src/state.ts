import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { statePath } from "./paths.js";

export type InstalledPluginRecord = {
  name: string;
  version: string;
  source: string;
  id: string | null;
};

export type PendingOperation = {
  action: "add" | "remove" | "update";
  source?: string;
  name?: string;
  startedAt: string;
  ready: boolean;
  plugins: InstalledPluginRecord[];
};

export type PluginState = {
  version: 1;
  /** Committed generation directory under `plugins/generations/`; null means no plugins. */
  activeGeneration: string | null;
  plugins: InstalledPluginRecord[];
  /** Written only by pre-hot-swap versions; migrated away by PluginManager.initialize(). */
  pending: PendingOperation | null;
};

export async function readState(dataDir: string): Promise<PluginState> {
  try {
    const raw = await readFile(statePath(dataDir), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPluginState(parsed)) {
      throw new Error("invalid plugin state");
    }
    return normalizeState(parsed);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return { version: 1, activeGeneration: null, plugins: [], pending: null };
    }
    throw error;
  }
}

export async function writeState(dataDir: string, state: PluginState): Promise<void> {
  const path = statePath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

type StoredState = Omit<PluginState, "activeGeneration" | "pending"> & {
  activeGeneration?: unknown;
  pending?: unknown;
};

function normalizeState(state: StoredState): PluginState {
  const pending = state.pending === null || state.pending === undefined ? null : state.pending;
  return {
    version: 1,
    activeGeneration: typeof state.activeGeneration === "string" ? state.activeGeneration : null,
    plugins: Array.isArray(state.plugins) ? state.plugins : [],
    pending: isPendingOperation(pending)
      ? {
          ...pending,
          ready: pending.ready === true,
          plugins: Array.isArray(pending.plugins) ? pending.plugins : [],
        }
      : null,
  };
}

function isPluginState(value: unknown): value is StoredState {
  if (!value || typeof value !== "object") {
    return false;
  }
  if (!("version" in value) || value.version !== 1) {
    return false;
  }
  return "plugins" in value && Array.isArray(value.plugins);
}

function isPendingOperation(value: unknown): value is PendingOperation {
  if (!value || typeof value !== "object") {
    return false;
  }
  if (!("action" in value)) {
    return false;
  }
  if (value.action !== "add" && value.action !== "remove" && value.action !== "update") {
    return false;
  }
  return "startedAt" in value && typeof value.startedAt === "string";
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}