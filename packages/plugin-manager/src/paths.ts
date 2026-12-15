import { homedir } from "node:os";
import { join } from "node:path";

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.VIATE_DATA_DIR?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  return join(homedir(), ".viate");
}

export function pluginRoot(dataDir: string): string {
  return join(dataDir, "plugins");
}

export function lockPath(dataDir: string): string {
  return join(pluginRoot(dataDir), "lock");
}

export function statePath(dataDir: string): string {
  return join(pluginRoot(dataDir), "state.json");
}

export function generationsDir(dataDir: string): string {
  return join(pluginRoot(dataDir), "generations");
}

export function generationDir(dataDir: string, generation: string): string {
  return join(generationsDir(dataDir), generation);
}

/** Scratch workspace for an in-progress install; renamed into a generation on commit. */
export function workDir(dataDir: string): string {
  return join(pluginRoot(dataDir), "work");
}

export function generationReadyPath(dir: string): string {
  return join(dir, ".viate-ready");
}

// Pre-hot-swap layout, read only by migration in PluginManager.initialize().
export function legacyActiveDir(dataDir: string): string {
  return join(pluginRoot(dataDir), "active");
}

export function legacyPendingDir(dataDir: string): string {
  return join(pluginRoot(dataDir), "pending");
}

export function legacyPendingReadyPath(dataDir: string): string {
  return join(legacyPendingDir(dataDir), ".viate-ready");
}