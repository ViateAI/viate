import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export type PluginPackageJson = {
  name: string;
  version: string;
  viate?: {
    id?: string;
    entry?: string;
  };
  scripts?: Record<string, string>;
};

export type LoadedManifest = {
  name: string;
  version: string;
  id: string | null;
  entry: string | null;
  packageDir: string;
  packageJsonPath: string;
};

export async function readPackageJson(packageDir: string): Promise<PluginPackageJson> {
  const packageJsonPath = join(packageDir, "package.json");
  const raw = await readFile(packageJsonPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`invalid package.json: ${packageJsonPath}`);
  }
  if (!("name" in parsed) || typeof parsed.name !== "string" || parsed.name.length === 0) {
    throw new Error(`package.json missing name: ${packageJsonPath}`);
  }
  const version =
    "version" in parsed && typeof parsed.version === "string" ? parsed.version : "0.0.0";
  const viate =
    "viate" in parsed && parsed.viate && typeof parsed.viate === "object"
      ? parsed.viate
      : undefined;
  const id =
    viate && "id" in viate && typeof viate.id === "string" && viate.id.trim().length > 0
      ? viate.id.trim()
      : null;
  const entry =
    viate && "entry" in viate && typeof viate.entry === "string" && viate.entry.trim().length > 0
      ? viate.entry.trim()
      : null;
  let scripts: Record<string, string> | undefined;
  if ("scripts" in parsed && parsed.scripts && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) {
    const collected: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.scripts as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim().length > 0) {
        collected[key] = value;
      }
    }
    if (Object.keys(collected).length > 0) {
      scripts = collected;
    }
  }
  return {
    name: parsed.name,
    version,
    viate: id || entry ? { id: id ?? undefined, entry: entry ?? undefined } : undefined,
    ...(scripts ? { scripts } : {}),
  };
}

export async function loadManifest(packageDir: string): Promise<LoadedManifest> {
  const pkg = await readPackageJson(packageDir);
  return {
    name: pkg.name,
    version: pkg.version,
    id: pkg.viate?.id ?? null,
    entry: pkg.viate?.entry ?? null,
    packageDir,
    packageJsonPath: join(packageDir, "package.json"),
  };
}

export function resolveSafeEntryPath(packageDir: string, entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed || trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    throw new Error(`invalid viate.entry: ${entry}`);
  }
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`invalid viate.entry: must be a relative path within package (${entry})`);
  }
  if (trimmed.includes("\\")) {
    throw new Error(`invalid viate.entry: backslashes are not allowed (${entry})`);
  }
  const root = resolve(packageDir);
  const resolved = resolve(root, trimmed);
  const rel = relative(root, resolved);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`invalid viate.entry: escapes package directory (${entry})`);
  }
  return resolved;
}

export async function checkPluginEntryFile(packageDir: string, entry: string): Promise<"exists" | "missing"> {
  const resolved = resolveSafeEntryPath(packageDir, entry);
  const realRoot = await realpath(packageDir);
  const normalizedRel = relative(resolve(packageDir), resolved);
  const segments = normalizedRel.split(sep).filter(Boolean);

  let current = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const isLast = i === segments.length - 1;
    let linkInfo;
    try {
      linkInfo = await lstat(current);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return "missing";
      }
      throw error;
    }

    if (linkInfo.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(current);
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          throw new Error(`invalid viate.entry: dangling symlink cannot be safely resolved (${entry})`);
        }
        throw error;
      }
      const targetRel = relative(realRoot, realTarget);
      if (targetRel.startsWith("..") || isAbsolute(targetRel) || (isLast && (!targetRel || targetRel === "."))) {
        throw new Error(`invalid viate.entry: escapes package directory (${entry})`);
      }
      const targetInfo = await stat(realTarget);
      if (!isLast && !targetInfo.isDirectory()) {
        throw new Error(`invalid viate.entry: parent path is not a directory (${entry})`);
      }
      if (isLast && !targetInfo.isFile()) {
        throw new Error(`invalid viate.entry: not a file (${entry})`);
      }
      continue;
    }

    if (!isLast && !linkInfo.isDirectory()) {
      throw new Error(`invalid viate.entry: parent path is not a directory (${entry})`);
    }
    if (isLast && !linkInfo.isFile()) {
      throw new Error(`invalid viate.entry: not a file (${entry})`);
    }
  }

  const realEntry = await realpath(resolved);
  const rel = relative(realRoot, realEntry);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`invalid viate.entry: escapes package directory (${entry})`);
  }
  return "exists";
}

export async function assertValidPluginEntry(packageDir: string, entry: string): Promise<string> {
  const status = await checkPluginEntryFile(packageDir, entry);
  if (status === "missing") {
    throw new Error(`missing viate.entry file: ${entry}`);
  }
  return resolveSafeEntryPath(packageDir, entry);
}

export function resolveEntryUrl(packageDir: string, entry: string): string {
  return pathToFileURL(resolveSafeEntryPath(packageDir, entry)).href;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
