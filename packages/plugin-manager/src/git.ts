import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pathExists } from "./fs.js";
import { assertValidPluginEntry, checkPluginEntryFile, readPackageJson } from "./manifest.js";
import { pluginRoot } from "./paths.js";
import { assertSafePackageArg, extractSourceSecrets, redactSource } from "./source.js";
import { runGit, runPnpm } from "./spawn.js";
import type { InstalledPluginGit } from "./state.js";

export type ParsedGitHttpAuth = {
  origin: string;
  header: string;
};

export type ParsedGitSource = {
  cloneUrl: string;
  redactedUrl: string;
  displaySource: string;
  ref?: string;
  subdir?: string;
  httpAuth?: ParsedGitHttpAuth;
  secrets: string[];
};

export type PackedGitPlugin = {
  packageName: string;
  packedRelativeSpec: string;
  packedFileName: string;
  git: InstalledPluginGit;
};

const PACKED_DIR_NAME = ".packed";
const GIT_BUILD_PREFIX = ".git-build-";
const BUILD_SCRIPT_PRIORITY = ["build", "prepack", "prepare"] as const;
const ARCHIVE_EXT_RE = /\.(?:tgz|tar\.gz|tar|zip)$/i;
const ARCHIVE_PATH_RE = /\/(?:releases|archive|tarball|packages)\/|\/-\//i;
const SCP_SSH_RE = /^([a-zA-Z0-9._-]+)@([a-zA-Z0-9][a-zA-Z0-9.-]*):([^\s#]+)$/;
const PNPM_ALIAS_PROTOCOLS = new Set(["npm", "file", "link", "workspace", "jsr"]);
const SHORTHAND_HOSTS: Record<string, { host: string; allowSubgroups: boolean }> = {
  github: { host: "github.com", allowSubgroups: false },
  gitlab: { host: "gitlab.com", allowSubgroups: true },
  bitbucket: { host: "bitbucket.org", allowSubgroups: false },
};
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/i;

const BUILD_SUBPROCESS_ENV: NodeJS.ProcessEnv = {
  COREPACK_ENABLE_STRICT: "0",
  npm_config_manage_package_manager_versions: "false",
  npm_config_enable_pre_post_scripts: "false",
  pnpm_config_enable_pre_post_scripts: "false",
  npm_config_verify_deps_before_run: "false",
  pnpm_config_verify_deps_before_run: "false",
};

export function parseGitFragment(rawFragment: string): { ref?: string; subdir?: string } {
  if (!rawFragment) {
    return {};
  }
  const parts = rawFragment.split("&");
  let ref: string | undefined;
  let subdir: string | undefined;

  for (const part of parts) {
    if (!part) {
      throw new Error("invalid git source fragment");
    }
    if (part.startsWith("path:")) {
      if (subdir !== undefined) {
        throw new Error("duplicate path in git source fragment");
      }
      subdir = validateGitSubdir(part.slice("path:".length));
    } else {
      if (ref !== undefined) {
        throw new Error("duplicate ref in git source fragment");
      }
      ref = validateGitRef(part);
    }
  }

  return {
    ...(ref ? { ref } : {}),
    ...(subdir ? { subdir } : {}),
  };
}

export function validateGitRef(raw: string): string {
  if (!raw || /\s/.test(raw) || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`invalid git ref: ${raw}`);
  }
  if (raw.startsWith("-") || raw.startsWith("/") || raw.startsWith(".")) {
    throw new Error(`invalid git ref: ${raw}`);
  }
  if (raw.endsWith("/") || raw.endsWith(".") || raw.endsWith(".lock")) {
    throw new Error(`invalid git ref: ${raw}`);
  }
  if (raw.includes("..") || raw.includes("//") || raw.includes("@{") || /[~^:?*[\\]/.test(raw)) {
    throw new Error(`invalid git ref: ${raw}`);
  }
  return raw;
}

export function validateGitSubdir(raw: string): string {
  if (!raw || /\s/.test(raw) || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`invalid git subdir: ${raw}`);
  }
  if (
    raw.startsWith("-") ||
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    raw.includes("\\") ||
    /^[a-zA-Z]:/.test(raw)
  ) {
    throw new Error(`invalid git subdir: ${raw}`);
  }
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error(`invalid git subdir: ${raw}`);
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`invalid git subdir: ${raw}`);
    }
  }
  return trimmed;
}

export function parseGitRemoteSource(source: string): ParsedGitSource | null {
  const trimmed = source.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Hosting platform shorthands: github:owner/repo, gitlab:group/repo, bitbucket:owner/repo
  const shorthandMatch = /^(github|gitlab|bitbucket):(.*)$/i.exec(trimmed);
  if (shorthandMatch) {
    const providerKey = shorthandMatch[1]!.toLowerCase();
    const spec = SHORTHAND_HOSTS[providerKey]!;
    const { base, rawFragment } = splitFragment(shorthandMatch[2]!);
    const cleaned = base.replace(/\/+$/, "").replace(/\.git$/i, "");
    const segments = cleaned.split("/");
    const minSegments = 2;
    const maxSegments = spec.allowSubgroups ? Infinity : 2;
    if (
      !cleaned ||
      segments.length < minSegments ||
      segments.length > maxSegments ||
      segments.some((seg) => !isSafeRepoSegment(seg))
    ) {
      throw new Error(`invalid ${providerKey} repository shorthand: ${redactSource(trimmed)}`);
    }
    const fragment = parseGitFragment(rawFragment);
    const cloneUrl = `https://${spec.host}/${segments.join("/")}.git`;
    return {
      cloneUrl,
      redactedUrl: cloneUrl,
      displaySource: redactSource(trimmed),
      ...fragment,
      secrets: [],
    };
  }

  // 2. Explicit git protocols: git+https://, git+http://, git+ssh://, git+file://, git://, ssh://
  if (/^(?:git\+(?:https?|ssh|file)|git|ssh):\/\//i.test(trimmed)) {
    const { base, rawFragment } = splitFragment(trimmed);
    const rest = /^git\+/i.test(base) ? base.slice(4) : base;
    const url = parseUrlOrThrow(rest, trimmed);
    if (url.protocol === "ssh:" && (!url.hostname || url.hostname.startsWith("-"))) {
      throw new Error(`invalid git repository URL: ${redactSource(trimmed)}`);
    }
    const fragment = parseGitFragment(rawFragment);
    return buildUrlGitSource(url, trimmed, fragment);
  }

  // 3. HTTP / HTTPS URLs (explicit .git or known hosting root repo URL)
  if (/^https?:\/\//i.test(trimmed)) {
    const { base, rawFragment } = splitFragment(trimmed);
    const url = parseUrlOrThrow(base, trimmed);
    const pathname = url.pathname;
    const normalizedPath = pathname.replace(/\/+$/, "");
    if (ARCHIVE_EXT_RE.test(normalizedPath)) {
      return null;
    }

    const isExplicitGit = normalizedPath.toLowerCase().endsWith(".git");
    if (!isExplicitGit && ARCHIVE_PATH_RE.test(pathname)) {
      return null;
    }
    const isKnownHostRepo = url.protocol === "https:" && isKnownHostingRootRepo(url.hostname, normalizedPath);
    if (!isExplicitGit && !isKnownHostRepo) {
      return null;
    }

    const fragment = parseGitFragment(rawFragment);
    return buildUrlGitSource(url, trimmed, fragment);
  }

  // 4. SCP-style SSH: git@host:owner/repo[.git][#ref]
  if (!trimmed.includes("://")) {
    const { base, rawFragment } = splitFragment(trimmed);
    const scpMatch = SCP_SSH_RE.exec(base);
    if (scpMatch) {
      const host = scpMatch[2]!.toLowerCase();
      const repoPath = scpMatch[3]!;
      if (
        repoPath.startsWith("//") ||
        repoPath.startsWith("-") ||
        ARCHIVE_EXT_RE.test(repoPath) ||
        (PNPM_ALIAS_PROTOCOLS.has(host) && !repoPath.toLowerCase().endsWith(".git"))
      ) {
        return null;
      }
      const fragment = parseGitFragment(rawFragment);
      return {
        cloneUrl: base,
        redactedUrl: base,
        displaySource: redactSource(trimmed),
        ...fragment,
        secrets: [],
      };
    }
  }

  return null;
}

export async function resolveGitSource(
  source: string,
  cwd: string = process.cwd(),
): Promise<ParsedGitSource | null> {
  const remote = parseGitRemoteSource(source);
  if (remote) {
    return remote;
  }

  const trimmed = source.trim();
  if (!trimmed) {
    return null;
  }

  // 5. file:// URLs pointing to a .git path or an existing local git repository
  if (/^file:\/\//i.test(trimmed)) {
    const { base, rawFragment } = splitFragment(trimmed);
    const url = parseUrlOrThrow(base, trimmed);
    const normalizedPath = url.pathname.replace(/\/+$/, "");
    if (ARCHIVE_EXT_RE.test(normalizedPath)) {
      return null;
    }
    url.hash = "";
    url.search = "";
    const fsPath = fileURLToPath(url);
    if (normalizedPath.toLowerCase().endsWith(".git") || (await isLocalGitRepo(fsPath))) {
      const fragment = parseGitFragment(rawFragment);
      const cloneUrl = url.toString();
      return {
        cloneUrl,
        redactedUrl: cloneUrl,
        displaySource: redactSource(trimmed),
        ...fragment,
        secrets: [],
      };
    }
    return null;
  }

  // 6. Local filesystem paths pointing to a git repository (with optional #ref / #path:subdir)
  if (trimmed.includes("://")) {
    return null;
  }

  const directResolved = resolve(cwd, trimmed);
  if (await isLocalGitRepo(directResolved)) {
    const cloneUrl = pathToFileURL(directResolved).href;
    return {
      cloneUrl,
      redactedUrl: cloneUrl,
      displaySource: redactSource(trimmed),
      secrets: [],
    };
  }

  if (trimmed.includes("#")) {
    const { base, rawFragment } = splitFragment(trimmed);
    if (base) {
      const baseResolved = resolve(cwd, base);
      const isExplicitLocalGit =
        looksLikeLocalPath(base) && base.replace(/\/+$/, "").toLowerCase().endsWith(".git");
      if ((await isLocalGitRepo(baseResolved)) || isExplicitLocalGit) {
        const fragment = parseGitFragment(rawFragment);
        const cloneUrl = pathToFileURL(baseResolved).href;
        return {
          cloneUrl,
          redactedUrl: cloneUrl,
          displaySource: redactSource(trimmed),
          ...fragment,
          secrets: [],
        };
      }
    }
  } else if (looksLikeLocalPath(trimmed) && trimmed.replace(/\/+$/, "").toLowerCase().endsWith(".git")) {
    const cloneUrl = pathToFileURL(directResolved).href;
    return {
      cloneUrl,
      redactedUrl: cloneUrl,
      displaySource: redactSource(trimmed),
      secrets: [],
    };
  }

  return null;
}

export async function isLocalGitRepo(dir: string): Promise<boolean> {
  let info;
  try {
    info = await stat(dir);
  } catch {
    return false;
  }
  if (!info.isDirectory()) {
    return false;
  }
  if (await pathExists(join(dir, ".git"))) {
    return true;
  }
  const [head, objects, refs] = await Promise.all([
    stat(join(dir, "HEAD")).catch(() => null),
    stat(join(dir, "objects")).catch(() => null),
    stat(join(dir, "refs")).catch(() => null),
  ]);
  return Boolean(head?.isFile() && objects?.isDirectory() && refs?.isDirectory());
}

export async function buildAndPackGitPlugin(
  spec: ParsedGitSource,
  workDir: string,
  buildRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PackedGitPlugin> {
  const cloneDir = join(buildRoot, "repo");
  await cloneRepository(spec, cloneDir, buildRoot, env);

  const revResult = await runGit(["rev-parse", "HEAD"], cloneDir, env, {
    extraSecrets: spec.secrets,
    label: "git rev-parse",
  });
  const commit = revResult.stdout.trim();
  if (!FULL_COMMIT_RE.test(commit)) {
    throw new Error("git repository did not resolve to a valid commit SHA");
  }

  const realClone = await realpath(cloneDir);
  const packageDir = await resolveSubdirPackage(realClone, spec.subdir);
  const pkg = await readPackageJson(packageDir);
  const packageName = assertSafePackageArg(pkg.name, "name");
  const entry = pkg.viate?.entry;
  if (!entry) {
    throw new Error(`missing viate.entry in ${packageName}`);
  }

  const isWorkspace = Boolean(spec.subdir) && (await pathExists(join(realClone, "pnpm-workspace.yaml")));
  const workspaceIsolationArgs = isWorkspace ? [] : ["--ignore-workspace"];

  const entryStatus = await checkPluginEntryFile(packageDir, entry);
  if (entryStatus === "missing") {
    const buildScript = pickBuildScript(pkg.scripts);
    if (!buildScript) {
      throw new Error(
        `plugin entry "${entry}" is missing in ${packageName} and package.json has no build, prepack, or prepare script`,
      );
    }

    const installDir = isWorkspace ? realClone : packageDir;
    const installArgs = [
      "install",
      "--ignore-scripts",
      "--config.ignore-scripts=true",
      "--config.manage-package-manager-versions=false",
      "--no-frozen-lockfile",
      ...workspaceIsolationArgs,
    ];
    await runPnpm(installArgs, installDir, env, {
      extraEnv: BUILD_SUBPROCESS_ENV,
      extraSecrets: spec.secrets,
      label: "plugin build dependency install",
    });

    await runPnpm(
      [
        "--config.manage-package-manager-versions=false",
        "--config.enable-pre-post-scripts=false",
        "--config.verify-deps-before-run=false",
        ...workspaceIsolationArgs,
        "run",
        buildScript,
      ],
      packageDir,
      env,
      {
        extraEnv: BUILD_SUBPROCESS_ENV,
        extraSecrets: spec.secrets,
        label: `plugin build (${buildScript})`,
      },
    );

    await assertValidPluginEntry(packageDir, entry);
  }

  const packOutDir = join(buildRoot, "pack");
  await mkdir(packOutDir, { recursive: true });
  await runPnpm(
    [
      "pack",
      "--pack-destination",
      packOutDir,
      "--config.ignore-scripts=true",
      "--config.manage-package-manager-versions=false",
      "--config.verify-deps-before-run=false",
      ...workspaceIsolationArgs,
    ],
    packageDir,
    env,
    {
      extraEnv: BUILD_SUBPROCESS_ENV,
      extraSecrets: spec.secrets,
      label: "plugin pack",
    },
  );

  const packedEntries = (await readdir(packOutDir)).filter((file) => file.endsWith(".tgz")).sort();
  if (packedEntries.length === 0) {
    throw new Error(`plugin pack produced no tarball for ${packageName}`);
  }
  const sourceTarball = join(packOutDir, packedEntries[0]!);
  const packedFileName = `${slugifyPackageName(packageName)}-${commit.slice(0, 12)}-${randomUUID().slice(0, 8)}.tgz`;
  const packedDir = join(workDir, PACKED_DIR_NAME);
  await mkdir(packedDir, { recursive: true });
  await copyFile(sourceTarball, join(packedDir, packedFileName));

  const git: InstalledPluginGit = {
    url: spec.redactedUrl,
    ...(spec.ref ? { ref: spec.ref } : {}),
    ...(spec.subdir ? { subdir: spec.subdir } : {}),
    commit,
  };

  return {
    packageName,
    packedRelativeSpec: `file:./${PACKED_DIR_NAME}/${packedFileName}`,
    packedFileName,
    git,
  };
}

export async function prunePackedTarballs(workspaceDir: string): Promise<void> {
  const packedDir = join(workspaceDir, PACKED_DIR_NAME);
  let files: string[];
  try {
    files = await readdir(packedDir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return;
    }
    throw error;
  }

  const referenced = await readReferencedPackedFiles(workspaceDir);
  let remaining = 0;
  for (const file of files) {
    if (referenced.has(file)) {
      remaining += 1;
      continue;
    }
    await rm(join(packedDir, file), { recursive: true, force: true }).catch(() => undefined);
  }

  if (remaining === 0) {
    await rm(packedDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function cleanupStaleGitBuilds(dataDir: string): Promise<void> {
  const root = pluginRoot(dataDir);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(GIT_BUILD_PREFIX)) {
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function gitBuildPrefix(): string {
  return GIT_BUILD_PREFIX;
}

async function cloneRepository(
  spec: ParsedGitSource,
  cloneDir: string,
  buildRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const credentialArgs = originCredentialResetArgs(spec.cloneUrl);
  const remoteAuthEnv = gitRemoteAuthEnv(spec.httpAuth, env);
  const remoteGitOpts = (label: string) => ({
    extraSecrets: spec.secrets,
    extraEnv: remoteAuthEnv,
    label,
  });
  const localGitOpts = (label: string) => ({
    extraSecrets: spec.secrets,
    label,
  });

  if (!spec.ref) {
    try {
      await runGit([...credentialArgs, "clone", "--depth=1", "--", spec.cloneUrl, cloneDir], buildRoot, env, remoteGitOpts("git clone"));
      return;
    } catch (error) {
      if (!isShallowUnsupportedError(error)) {
        throw error;
      }
      await rm(cloneDir, { recursive: true, force: true });
      await runGit([...credentialArgs, "clone", "--", spec.cloneUrl, cloneDir], buildRoot, env, remoteGitOpts("git clone"));
      return;
    }
  }

  if (!COMMIT_SHA_RE.test(spec.ref)) {
    try {
      await runGit(
        [...credentialArgs, "clone", "--depth=1", "--branch", spec.ref, "--", spec.cloneUrl, cloneDir],
        buildRoot,
        env,
        remoteGitOpts("git clone"),
      );
      return;
    } catch (error) {
      if (isAuthFailureError(error)) {
        throw error;
      }
      if (isShallowUnsupportedError(error)) {
        await rm(cloneDir, { recursive: true, force: true });
        await runGit(
          [...credentialArgs, "clone", "--branch", spec.ref, "--", spec.cloneUrl, cloneDir],
          buildRoot,
          env,
          remoteGitOpts("git clone"),
        );
        return;
      }
      // Fall through to init + fetch for commit SHAs or non-branch refs.
    }
  }

  await rm(cloneDir, { recursive: true, force: true });
  await mkdir(cloneDir, { recursive: true });
  await runGit(["init"], cloneDir, env, localGitOpts("git init"));
  await runGit(["remote", "add", "origin", "--", spec.cloneUrl], cloneDir, env, localGitOpts("git remote add"));

  try {
    await runGit([...credentialArgs, "fetch", "--depth=1", "origin", "--", spec.ref], cloneDir, env, remoteGitOpts("git fetch"));
    await runGit(["checkout", "--detach", "FETCH_HEAD"], cloneDir, env, localGitOpts("git checkout"));
    return;
  } catch (error) {
    if (isAuthFailureError(error)) {
      throw error;
    }
    // Some servers disallow fetching an arbitrary SHA with --depth=1; retry without --depth=1.
  }

  try {
    await runGit([...credentialArgs, "fetch", "origin", "--", spec.ref], cloneDir, env, remoteGitOpts("git fetch"));
    await runGit(["checkout", "--detach", "FETCH_HEAD"], cloneDir, env, localGitOpts("git checkout"));
    return;
  } catch (error) {
    if (isAuthFailureError(error)) {
      throw error;
    }
    // Fall back to full fetch for short SHAs or dumb HTTP servers.
  }

  await runGit([...credentialArgs, "fetch", "origin"], cloneDir, env, remoteGitOpts("git fetch"));
  try {
    await runGit(["checkout", "--detach", spec.ref], cloneDir, env, localGitOpts("git checkout"));
  } catch {
    await runGit(["checkout", "--detach", `refs/remotes/origin/${spec.ref}`], cloneDir, env, localGitOpts("git checkout"));
  }
}

async function resolveSubdirPackage(realClone: string, subdir?: string): Promise<string> {
  if (!subdir) {
    return realClone;
  }
  const safeSubdir = validateGitSubdir(subdir);
  const candidate = resolve(realClone, safeSubdir);
  const preRel = relative(realClone, candidate);
  if (!preRel || preRel === "." || preRel.startsWith("..") || isAbsolute(preRel)) {
    throw new Error(`git subdir escapes repository root: ${subdir}`);
  }
  let info;
  try {
    info = await stat(candidate);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      throw new Error(`git subdir not found: ${subdir}`);
    }
    throw error;
  }
  if (!info.isDirectory()) {
    throw new Error(`git subdir is not a directory: ${subdir}`);
  }
  const realCandidate = await realpath(candidate);
  const postRel = relative(realClone, realCandidate);
  if (!postRel || postRel === "." || postRel.startsWith("..") || isAbsolute(postRel)) {
    throw new Error(`git subdir escapes repository root: ${subdir}`);
  }
  return realCandidate;
}

function pickBuildScript(scripts?: Record<string, string>): string | null {
  if (!scripts) {
    return null;
  }
  for (const name of BUILD_SCRIPT_PRIORITY) {
    if (typeof scripts[name] === "string" && scripts[name]!.trim().length > 0) {
      return name;
    }
  }
  return null;
}

async function readReferencedPackedFiles(workspaceDir: string): Promise<Set<string>> {
  const referenced = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(await readFile(join(workspaceDir, "package.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || !("dependencies" in parsed) || !parsed.dependencies) {
      return referenced;
    }
    if (typeof parsed.dependencies !== "object") {
      return referenced;
    }
    for (const value of Object.values(parsed.dependencies as Record<string, unknown>)) {
      if (typeof value !== "string") {
        continue;
      }
      const match = /^file:(?:\.\/)?\.packed\/([^/\\]+)$/.exec(value);
      if (match?.[1]) {
        referenced.add(match[1]);
      }
    }
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw error;
    }
  }
  return referenced;
}

function isKnownHostingRootRepo(hostname: string, normalizedPath: string): boolean {
  const host = hostname.toLowerCase();
  const segments = normalizedPath.split("/").filter(Boolean);
  if (host === "github.com" || host === "bitbucket.org") {
    return segments.length === 2 && segments.every(isSafeRepoSegment);
  }
  if (host === "gitlab.com") {
    return segments.length >= 2 && segments.every((seg) => seg !== "-" && isSafeRepoSegment(seg));
  }
  return false;
}

function isSafeRepoSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") {
    return false;
  }
  if (segment.startsWith("-") || segment.startsWith(".") || /[\s?#@\\]/.test(segment)) {
    return false;
  }
  return true;
}

function looksLikeLocalPath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("./") || value.startsWith("../");
}

function splitFragment(input: string): { base: string; rawFragment: string } {
  const idx = input.indexOf("#");
  if (idx === -1) {
    return { base: input, rawFragment: "" };
  }
  return { base: input.slice(0, idx), rawFragment: input.slice(idx + 1) };
}

function parseUrlOrThrow(candidate: string, original: string): URL {
  try {
    return new URL(candidate);
  } catch {
    throw new Error(`invalid git repository URL: ${redactSource(original)}`);
  }
}

function slugifyPackageName(name: string): string {
  const cleaned = name
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "plugin";
}

function buildUrlGitSource(
  url: URL,
  original: string,
  fragment: { ref?: string; subdir?: string },
): ParsedGitSource {
  const rawWithoutHash = new URL(url.toString());
  rawWithoutHash.hash = "";
  const secrets = new Set<string>(extractSourceSecrets(rawWithoutHash.toString()));

  let httpAuth: ParsedGitHttpAuth | undefined;
  if (url.protocol === "http:" || url.protocol === "https:") {
    if (url.username || url.password) {
      const user = decodeUrlComponentSafe(url.username);
      const pass = decodeUrlComponentSafe(url.password);
      const basicToken = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
      httpAuth = {
        origin: url.origin,
        header: `Authorization: Basic ${basicToken}`,
      };
      secrets.add(basicToken);
    }
    url.username = "";
    url.password = "";
    url.search = "";
  } else if (url.protocol === "ssh:") {
    url.password = "";
    url.search = "";
  }
  url.hash = "";

  const cloneUrl = url.toString();
  return {
    cloneUrl,
    redactedUrl: redactSource(cloneUrl),
    displaySource: redactSource(original),
    ...fragment,
    ...(httpAuth ? { httpAuth } : {}),
    secrets: [...secrets],
  };
}

function decodeUrlComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function gitRemoteAuthEnv(
  httpAuth: ParsedGitHttpAuth | undefined,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | undefined {
  if (!httpAuth) {
    return undefined;
  }
  // Pass one-time HTTP(S) Basic auth strictly in memory via GIT_CONFIG_* scoped
  // to the target origin, and isolate from ~/.gitconfig credential helpers so
  // credentials never enter .git/config, argv, or host credential stores.
  const existingCountRaw = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "0", 10);
  const existingCount = Number.isFinite(existingCountRaw) && existingCountRaw > 0 ? existingCountRaw : 0;
  return {
    ...(baseEnv.GIT_CONFIG_GLOBAL ? {} : { GIT_CONFIG_GLOBAL: "/dev/null" }),
    GIT_CONFIG_COUNT: String(existingCount + 1),
    [`GIT_CONFIG_KEY_${existingCount}`]: `http.${httpAuth.origin}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${existingCount}`]: httpAuth.header,
  };
}

function originCredentialResetArgs(cloneUrl: string): string[] {
  if (!/^https?:\/\//i.test(cloneUrl)) {
    return [];
  }
  try {
    const parsed = new URL(cloneUrl);
    return ["-c", `credential.${parsed.origin}.helper=`];
  } catch {
    return [];
  }
}

function isShallowUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /does not support shallow/i.test(message);
}

function isAuthFailureError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /authentication failed|could not read username|terminal prompts disabled|401|403/i.test(message);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
