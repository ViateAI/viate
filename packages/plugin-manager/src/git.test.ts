import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { ProviderHandler } from "@viateai/sdk";
import { parseGitRemoteSource, resolveGitSource } from "./git.js";
import { loadActivePlugins } from "./loader.js";
import { PluginManager } from "./manager.js";
import { generationDir, generationsDir, pluginRoot, statePath } from "./paths.js";
import { extractSourceSecrets, redactInstallerOutput, redactSource } from "./source.js";
import { readState } from "./state.js";

const FIXTURES = join(fileURLToPath(new URL("../test/fixtures", import.meta.url)));

describe("git source parsing and redaction", () => {
  it("recognizes supported Git repository formats and optional fragments", () => {
    const ghRoot = parseGitRemoteSource("https://github.com/ViateAI/viate-plugin-openai-compatible");
    assert.deepEqual(ghRoot, {
      cloneUrl: "https://github.com/ViateAI/viate-plugin-openai-compatible",
      redactedUrl: "https://github.com/ViateAI/viate-plugin-openai-compatible",
      displaySource: "https://github.com/ViateAI/viate-plugin-openai-compatible",
      secrets: [],
    });

    const ghRefAndPath = parseGitRemoteSource(
      "https://github.com/ViateAI/viate-plugin-openai-compatible/#feat/v2&path:packages/plugin-a",
    );
    assert.equal(ghRefAndPath?.cloneUrl, "https://github.com/ViateAI/viate-plugin-openai-compatible/");
    assert.equal(ghRefAndPath?.ref, "feat/v2");
    assert.equal(ghRefAndPath?.subdir, "packages/plugin-a");

    const glSubgroup = parseGitRemoteSource("https://gitlab.com/acme/plugins/my-plugin#v1.2.3");
    assert.equal(glSubgroup?.cloneUrl, "https://gitlab.com/acme/plugins/my-plugin");
    assert.equal(glSubgroup?.ref, "v1.2.3");

    const bbRoot = parseGitRemoteSource("https://bitbucket.org/acme/my-plugin#path:pkg");
    assert.equal(bbRoot?.cloneUrl, "https://bitbucket.org/acme/my-plugin");
    assert.equal(bbRoot?.subdir, "pkg");

    const explicitDotGit = parseGitRemoteSource("http://git.internal.example/team/plugin.git#main");
    assert.equal(explicitDotGit?.cloneUrl, "http://git.internal.example/team/plugin.git");
    assert.equal(explicitDotGit?.ref, "main");

    const explicitDotGitUnderPackages = parseGitRemoteSource("https://git.corp.example/packages/plugin.git");
    assert.equal(explicitDotGitUnderPackages?.cloneUrl, "https://git.corp.example/packages/plugin.git");

    const gitPlusHttps = parseGitRemoteSource("git+https://git.internal.example/team/plugin.git#0123456789abcdef");
    assert.equal(gitPlusHttps?.cloneUrl, "https://git.internal.example/team/plugin.git");
    assert.equal(gitPlusHttps?.ref, "0123456789abcdef");

    const sshUrl = parseGitRemoteSource("git+ssh://git@github.com/ViateAI/viate-plugin-openai-compatible.git#main");
    assert.equal(sshUrl?.cloneUrl, "ssh://git@github.com/ViateAI/viate-plugin-openai-compatible.git");
    assert.equal(sshUrl?.redactedUrl, "ssh://git@github.com/ViateAI/viate-plugin-openai-compatible.git");

    const scpSsh = parseGitRemoteSource("git@github.com:ViateAI/viate-plugin-openai-compatible.git#v1.0.0");
    assert.equal(scpSsh?.cloneUrl, "git@github.com:ViateAI/viate-plugin-openai-compatible.git");
    assert.equal(scpSsh?.ref, "v1.0.0");

    const ghShorthand = parseGitRemoteSource("github:ViateAI/viate-plugin-openai-compatible#main");
    assert.equal(ghShorthand?.cloneUrl, "https://github.com/ViateAI/viate-plugin-openai-compatible.git");
    assert.equal(ghShorthand?.ref, "main");

    const glShorthand = parseGitRemoteSource("gitlab:acme/sub/plugin#path:packages/a&v2.0.0");
    assert.equal(glShorthand?.cloneUrl, "https://gitlab.com/acme/sub/plugin.git");
    assert.equal(glShorthand?.ref, "v2.0.0");
    assert.equal(glShorthand?.subdir, "packages/a");

    const bbShorthand = parseGitRemoteSource("bitbucket:acme/plugin");
    assert.equal(bbShorthand?.cloneUrl, "https://bitbucket.org/acme/plugin.git");
  });

  it("does not misclassify npm packages, tarballs, release downloads, or archive URLs", () => {
    for (const nonGit of [
      "@viateai/plugin-openai-compatible",
      "@viateai/plugin-openai-compatible@1.0.0",
      "viate-plugin-foo",
      "./plugin.tgz",
      "/data/plugins/official.tgz",
      "https://registry.npmjs.org/@viateai/sdk/-/sdk-2.0.0.tgz",
      "https://github.com/ViateAI/viate-plugin-openai-compatible/releases/download/v1.0.0/plugin.tgz",
      "https://github.com/ViateAI/viate-plugin-openai-compatible/archive/refs/tags/v1.0.0.tar.gz",
      "https://gitlab.com/acme/plugin/-/archive/main/plugin-main.tar.gz",
      "https://example.com/downloads/plugin.tar.gz",
      "alias@npm:@viateai/plugin-foo",
      "alias@file:../local-dir",
      "git@-badhost:org/repo.git",
    ]) {
      assert.equal(parseGitRemoteSource(nonGit), null, `expected non-git: ${nonGit}`);
    }
  });

  it("rejects unsafe refs, path traversals, and malformed shorthands", () => {
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#--upload-pack"), /invalid git ref/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#bad ref"), /invalid git ref/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#a..b"), /invalid git ref/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#path:../escape"), /invalid git subdir/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#path:/etc/passwd"), /invalid git subdir/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#path:-bad"), /invalid git subdir/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#main&other"), /duplicate ref/);
    assert.throws(() => parseGitRemoteSource("https://github.com/org/repo#path:a&path:b"), /duplicate path/);
    assert.throws(() => parseGitRemoteSource("github:only-one-segment"), /invalid github repository shorthand/);
    assert.throws(() => parseGitRemoteSource("ssh://-badhost/org/repo.git"), /invalid git repository URL/);
  });

  it("redacts embedded tokens, GitLab/GitHub tokens, uppercase GIT+, x-oauth-basic, and extra secrets", () => {
    const ghTok = ["ghp", "0123456789abcdef"].join("_");
    const glTok = ["glpat", "0123456789abcdef"].join("-");
    const opaque = ["opaque", "tok", "987654321"].join("_");

    const url = `https://x-access-token:${ghTok}@github.com/org/repo.git?token=${opaque}#main`;
    assert.equal(redactSource(url), "https://github.com/org/repo.git");
    const secrets = extractSourceSecrets(url);
    assert.ok(secrets.includes(ghTok));
    assert.ok(secrets.includes(opaque));

    const upperGitUrl = `GIT+https://${opaque}:x-oauth-basic@github.com/org/repo.git#main`;
    assert.equal(redactSource(upperGitUrl), "git+https://github.com/org/repo.git");
    assert.ok(extractSourceSecrets(upperGitUrl).includes(opaque));
    assert.equal(redactSource("GIT+ssh://git:pass123@github.com/org/repo.git"), "git+ssh://git@github.com/org/repo.git");

    const output = redactInstallerOutput(
      `fatal: auth failed for '${url}' x-access-token:${opaque} token=${glTok} raw=${opaque}`,
      secrets,
    );
    assert.doesNotMatch(output, new RegExp(ghTok));
    assert.doesNotMatch(output, new RegExp(glTok));
    assert.doesNotMatch(output, new RegExp(opaque));
  });
});

describe("PluginManager Git repository lifecycle", { timeout: 240_000 }, () => {
  it("builds a source-only Git repo on demand without running install hooks or keeping devDeps", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-src-"));
    const dataDir = join(root, "data");
    const probeDir = join(root, "probes");
    await mkdir(probeDir, { recursive: true });
    try {
      const depTarball = await createHookProbeDep(join(root, "dep-src"), join(root, "dep-pack"), probeDir);
      const preinstallProbe = join(probeDir, "pkg-preinstall.txt");
      const bareRepo = await createGitPluginRepo(join(root, "repo"), {
        name: "@viate-test/git-source",
        version: "0.0.0",
        id: "git-source",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: "build",
        marker: "built-from-src",
        extraPackageFields: {
          devDependencies: {
            "@viate-test/hook-dep": `file:${depTarball}`,
          },
          scripts: {
            preinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(preinstallProbe)}, 'ran')"`,
          },
        },
      });

      const manager = new PluginManager({ dataDir });
      const listed = await manager.add(`git+file://${bareRepo.bareDir}`);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.name, "@viate-test/git-source");
      assert.equal(listed[0]?.id, "git-source");
      assert.equal(listed[0]?.status, "active");
      assert.equal(listed[0]?.git?.commit, bareRepo.headCommit);
      assert.equal(listed[0]?.git?.url, `file://${bareRepo.bareDir}`);

      // Neither the package preinstall nor dependency preinstall/postinstall ran.
      assert.equal(await exists(preinstallProbe), false);
      assert.equal(await exists(join(probeDir, "dep-preinstall.txt")), false);
      assert.equal(await exists(join(probeDir, "dep-postinstall.txt")), false);

      // No devDependencies in the committed generation and no leftover .git-build-* dir.
      const state = await readState(dataDir);
      const genPath = generationDir(dataDir, state.activeGeneration!);
      assert.equal(await exists(join(genPath, "node_modules", "@viate-test", "hook-dep")), false);
      assert.equal(await hasStaleGitBuildDirs(dataDir), false);

      // Plugin loads and executes cleanly.
      const loaded = await loadActivePlugins(manager);
      assert.deepEqual(loaded.failures, []);
      assert.equal(loaded.plugins.length, 1);
      assert.equal(await markerOf(loaded.plugins[0]!.provider), "built-from-src");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs only the selected build, prepack, or prepare script without implicit pre/post hooks", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-only-selected-"));
    try {
      for (const scriptName of ["build", "prepack", "prepare"] as const) {
        const caseDir = join(root, scriptName);
        const dataDir = join(caseDir, "data");
        const probeDir = join(caseDir, "probes");
        await mkdir(probeDir, { recursive: true });

        const preProbe = join(probeDir, `pre${scriptName}.txt`);
        const mainProbe = join(probeDir, `${scriptName}.txt`);
        const postProbe = join(probeDir, `post${scriptName}.txt`);
        const preinstallProbe = join(probeDir, "preinstall.txt");

        const bareRepo = await createGitPluginRepo(join(caseDir, "repo"), {
          name: `@viate-test/git-only-${scriptName}`,
          version: "0.0.0",
          id: `git-only-${scriptName}`,
          entry: "dist/index.js",
          prebuilt: false,
          buildScriptName: scriptName,
          marker: `built-via-${scriptName}`,
          extraPackageFields: {
            scripts: {
              preinstall: `node -e "require('node:fs').writeFileSync('${preinstallProbe.replace(/\\/g, "\\\\")}', 'ran')"`,
              [`pre${scriptName}`]: `node -e "require('node:fs').writeFileSync('${preProbe.replace(/\\/g, "\\\\")}', 'ran')"`,
              [scriptName]: `node -e "const fs=require('node:fs'); fs.writeFileSync('${mainProbe.replace(/\\/g, "\\\\")}', 'ran'); fs.mkdirSync('dist',{recursive:true}); fs.copyFileSync('src/entry.mjs','dist/index.js');"`,
              [`post${scriptName}`]: `node -e "require('node:fs').writeFileSync('${postProbe.replace(/\\/g, "\\\\")}', 'ran')"`,
            },
          },
        });

        const manager = new PluginManager({ dataDir });
        const listed = await manager.add(bareRepo.bareDir);
        assert.equal(listed.length, 1);
        assert.equal(listed[0]?.git?.commit, bareRepo.headCommit);

        assert.equal(await exists(mainProbe), true, `${scriptName} should have run`);
        assert.equal(await exists(preProbe), false, `pre${scriptName} must not run`);
        assert.equal(await exists(postProbe), false, `post${scriptName} must not run`);
        assert.equal(await exists(preinstallProbe), false, `preinstall must not run`);

        const loaded = await loadActivePlugins(manager);
        assert.deepEqual(loaded.failures, []);
        assert.equal(await markerOf(loaded.plugins[0]!.provider), `built-via-${scriptName}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("installs a prebuilt Git repo without running build, prepack, or prepare scripts", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-prebuilt-"));
    const dataDir = join(root, "data");
    const buildProbe = join(root, "build-ran.txt");
    const prepackProbe = join(root, "prepack-ran.txt");
    const prepareProbe = join(root, "prepare-ran.txt");
    try {
      const bareRepo = await createGitPluginRepo(join(root, "repo"), {
        name: "@viate-test/git-prebuilt",
        version: "1.0.0",
        id: "git-prebuilt",
        entry: "dist/index.js",
        prebuilt: true,
        marker: "already-built",
        extraPackageFields: {
          scripts: {
            build: `node -e "require('node:fs').writeFileSync(${JSON.stringify(buildProbe)}, 'ran'); process.exit(1)"`,
            prepack: `node -e "require('node:fs').writeFileSync(${JSON.stringify(prepackProbe)}, 'ran'); process.exit(1)"`,
            prepare: `node -e "require('node:fs').writeFileSync(${JSON.stringify(prepareProbe)}, 'ran'); process.exit(1)"`,
          },
        },
      });

      const manager = new PluginManager({ dataDir });
      const listed = await manager.add(bareRepo.bareDir);
      assert.equal(listed.length, 1);
      assert.equal(await exists(buildProbe), false);
      assert.equal(await exists(prepackProbe), false);
      assert.equal(await exists(prepareProbe), false);

      const loaded = await loadActivePlugins(manager);
      assert.deepEqual(loaded.failures, []);
      assert.equal(await markerOf(loaded.plugins[0]!.provider), "already-built");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports #branch, #tag, #<commit>, and #path:<subdir>", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-refs-"));
    try {
      const repo = await createMultiRefGitRepo(join(root, "repo"));

      // Tag v1.0.0
      const dataTag = join(root, "data-tag");
      const tagMgr = new PluginManager({ dataDir: dataTag });
      const tagListed = await tagMgr.add(`file://${repo.bareDir}#v1.0.0`);
      assert.equal(tagListed[0]?.git?.ref, "v1.0.0");
      assert.equal(tagListed[0]?.git?.commit, repo.commitV1);
      assert.equal(await markerOf((await loadActivePlugins(tagMgr)).plugins[0]!.provider), "v1-tag");

      // Feature branch
      const dataBranch = join(root, "data-branch");
      const branchMgr = new PluginManager({ dataDir: dataBranch });
      const branchListed = await branchMgr.add(`${repo.bareDir}#feature/alt`);
      assert.equal(branchListed[0]?.git?.ref, "feature/alt");
      assert.equal(branchListed[0]?.git?.commit, repo.commitFeature);
      assert.equal(await markerOf((await loadActivePlugins(branchMgr)).plugins[0]!.provider), "feature-branch");

      // Commit SHA (older commit on main)
      const dataCommit = join(root, "data-commit");
      const commitMgr = new PluginManager({ dataDir: dataCommit });
      const commitListed = await commitMgr.add(`git+file://${repo.bareDir}#${repo.commitV1}`);
      assert.equal(commitListed[0]?.git?.ref, repo.commitV1);
      assert.equal(commitListed[0]?.git?.commit, repo.commitV1);
      assert.equal(await markerOf((await loadActivePlugins(commitMgr)).plugins[0]!.provider), "v1-tag");

      // Subdir monorepo package
      const dataSub = join(root, "data-sub");
      const subMgr = new PluginManager({ dataDir: dataSub });
      const subListed = await subMgr.add(`git+file://${repo.bareDir}#main&path:packages/sub-plugin`);
      assert.equal(subListed[0]?.name, "@viate-test/git-sub");
      assert.equal(subListed[0]?.git?.ref, "main");
      assert.equal(subListed[0]?.git?.subdir, "packages/sub-plugin");
      assert.equal(await markerOf((await loadActivePlugins(subMgr)).plugins[0]!.provider), "from-subdir");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("updates a Git plugin to a new commit even when version is unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-update-"));
    const dataDir = join(root, "data");
    try {
      const repo = await createGitPluginRepo(join(root, "repo"), {
        name: "@viate-test/git-updating",
        version: "0.0.0",
        id: "git-updating",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: "build",
        marker: "commit-one",
      });

      const manager = new PluginManager({ dataDir });
      const first = await manager.add(`git+file://${repo.bareDir}`);
      const firstCommit = first[0]?.git?.commit;
      assert.equal(firstCommit, repo.headCommit);
      assert.equal(await markerOf((await loadActivePlugins(manager)).plugins[0]!.provider), "commit-one");

      const secondCommit = await pushPluginCommit(repo.workDir, {
        name: "@viate-test/git-updating",
        version: "0.0.0",
        id: "git-updating",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: "build",
        marker: "commit-two",
      });
      assert.notEqual(secondCommit, firstCommit);

      const updated = await manager.update("@viate-test/git-updating");
      assert.equal(updated[0]?.version, "0.0.0");
      assert.equal(updated[0]?.git?.commit, secondCommit);
      const reloaded = await loadActivePlugins(manager);
      assert.deepEqual(reloaded.failures, []);
      assert.equal(await markerOf(reloaded.plugins[0]!.provider), "commit-two");

      // Remote package rename during update must be rejected and keep live generation intact.
      const beforeRename = await readState(dataDir);
      await pushPluginCommit(repo.workDir, {
        name: "@viate-test/git-renamed",
        version: "0.0.0",
        id: "git-updating",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: "build",
        marker: "renamed-commit",
      });
      await assert.rejects(
        () => manager.update("@viate-test/git-updating"),
        /does not match installed plugin/,
      );
      assert.equal((await readState(dataDir)).activeGeneration, beforeRename.activeGeneration);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid Git sources and missing entries while keeping the live generation and cleaning up", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-failures-"));
    const dataDir = join(root, "data");
    const packDir = join(root, "pack");
    await mkdir(packDir, { recursive: true });
    try {
      const manager = new PluginManager({ dataDir });
      await manager.add(await packFixture("ok-plugin", packDir));
      const before = await readState(dataDir);

      // 1. Missing viate.entry
      const noEntryRepo = await createGitPluginRepo(join(root, "no-entry"), {
        name: "@viate-test/bad-no-entry",
        version: "1.0.0",
        id: "bad-no-entry",
        entry: null,
        prebuilt: true,
        marker: "none",
      });
      await assert.rejects(() => manager.add(noEntryRepo.bareDir), /missing viate\.entry/);

      // 2. Missing entry file and no build/prepack/prepare script
      const noBuildRepo = await createGitPluginRepo(join(root, "no-build"), {
        name: "@viate-test/bad-no-build",
        version: "1.0.0",
        id: "bad-no-build",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: null,
        marker: "none",
      });
      await assert.rejects(() => manager.add(noBuildRepo.bareDir), /no build, prepack, or prepare script/);

      // 3. Failing build script
      const failBuildRepo = await createGitPluginRepo(join(root, "fail-build"), {
        name: "@viate-test/bad-fail-build",
        version: "1.0.0",
        id: "bad-fail-build",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: "build",
        marker: "none",
        extraPackageFields: {
          scripts: { build: "node -e \"console.error('boom'); process.exit(2)\"" },
        },
      });
      await assert.rejects(() => manager.add(failBuildRepo.bareDir), /plugin build \(build\) failed/);

      // 4. viate.entry escaping package dir
      const escapeEntryRepo = await createGitPluginRepo(join(root, "escape-entry"), {
        name: "@viate-test/bad-escape",
        version: "1.0.0",
        id: "bad-escape",
        entry: "../escape.js",
        prebuilt: true,
        marker: "none",
      });
      await assert.rejects(() => manager.add(escapeEntryRepo.bareDir), /escapes package directory/);

      // 5. Symlink viate.entry escaping package dir
      const symlinkEscapeRepo = await createSymlinkEscapeGitRepo(join(root, "symlink-escape"));
      await assert.rejects(() => manager.add(symlinkEscapeRepo.bareDir), /escapes package directory/);

      // 5b. Pre-build ancestor symlink escaping package dir must fail BEFORE build with zero outside writes
      const outsideDir = join(root, "outside-target");
      await mkdir(outsideDir, { recursive: true });
      const parentEscapeBuildProbe = join(root, "parent-escape-build-ran.txt");
      const parentEscapeRepo = await createParentSymlinkEscapeGitRepo(
        join(root, "parent-symlink-escape"),
        outsideDir,
        parentEscapeBuildProbe,
      );
      await assert.rejects(() => manager.add(parentEscapeRepo.bareDir), /escapes package directory/);
      assert.equal(await exists(parentEscapeBuildProbe), false);
      assert.deepEqual(await readdir(outsideDir), []);

      // 5c. Dangling entry symlink & dangling parent symlink must fail BEFORE build with zero outside writes
      const danglingEntryProbe = join(root, "dangling-entry-build-ran.txt");
      const danglingEntryRepo = await createDanglingSymlinkGitRepo(
        join(root, "dangling-entry"),
        "entry",
        join(outsideDir, "escaped-entry.js"),
        danglingEntryProbe,
      );
      await assert.rejects(() => manager.add(danglingEntryRepo.bareDir), /dangling symlink/);
      assert.equal(await exists(danglingEntryProbe), false);
      assert.deepEqual(await readdir(outsideDir), []);

      const danglingParentProbe = join(root, "dangling-parent-build-ran.txt");
      const danglingParentRepo = await createDanglingSymlinkGitRepo(
        join(root, "dangling-parent"),
        "parent",
        join(outsideDir, "missing-outside-dir"),
        danglingParentProbe,
      );
      await assert.rejects(() => manager.add(danglingParentRepo.bareDir), /dangling symlink/);
      assert.equal(await exists(danglingParentProbe), false);
      assert.deepEqual(await readdir(outsideDir), []);

      // 6. Subdir traversal and nonexistent subdir
      await assert.rejects(
        () => manager.add(`file://${noBuildRepo.bareDir}#path:../outside`),
        /invalid git subdir/,
      );
      await assert.rejects(
        () => manager.add(`file://${noBuildRepo.bareDir}#path:does-not-exist`),
        /git subdir not found/,
      );

      // 7. Unreachable repo
      await assert.rejects(
        () => manager.add(`git+file://${join(root, "missing-repo.git")}`),
        /git clone failed/,
      );

      // 8. Non-Git tarball declaring viate.entry whose file is missing from the tarball
      const missingEntryTarball = await createMissingEntryTarball(join(root, "tarball-missing-entry"), packDir);
      await assert.rejects(() => manager.add(missingEntryTarball), /missing viate\.entry file/);

      // Live generation, state, and cleanup are completely intact.
      const after = await readState(dataDir);
      assert.equal(after.activeGeneration, before.activeGeneration);
      assert.deepEqual(after.plugins, before.plugins);
      assert.deepEqual(await readdir(generationsDir(dataDir)), [before.activeGeneration]);
      assert.equal(await hasStaleGitBuildDirs(dataDir), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves .packed across subsequent installs, cleans up on remove, and refreshes source across reinstalls", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-mixed-"));
    const dataDir = join(root, "data");
    const packDir = join(root, "pack");
    await mkdir(packDir, { recursive: true });
    try {
      const repo = await createGitPluginRepo(join(root, "repo"), {
        name: "@viate-test/versioned-plugin",
        version: "0.0.0",
        id: "fixture-versioned",
        entry: "dist/index.js",
        prebuilt: false,
        buildScriptName: "build",
        marker: "from-git",
      });
      const v1Tarball = await packFixture("versioned-plugin-v1", packDir);
      const v2Tarball = await packFixture("versioned-plugin-v2", packDir);
      const okTarball = await packFixture("ok-plugin", packDir);

      const manager = new PluginManager({ dataDir });

      // 1. Install v1 tarball -> reinstall v2 tarball -> source MUST refresh (fixes stale prior.source bug)
      await manager.add(v1Tarball);
      const afterV2 = await manager.add(v2Tarball);
      assert.equal(afterV2[0]?.source, v2Tarball);
      assert.equal(afterV2[0]?.git, undefined);

      // 2. Switch same plugin to Git source -> source & git metadata update
      const afterGit = await manager.add(`git+file://${repo.bareDir}`);
      assert.equal(afterGit[0]?.source, `git+file://${repo.bareDir}`);
      assert.equal(afterGit[0]?.git?.commit, repo.headCommit);
      const gitGen = (await readState(dataDir)).activeGeneration!;
      const packedInGitGen = await readdir(join(generationDir(dataDir, gitGen), ".packed"));
      assert.equal(packedInGitGen.length, 1);

      // 3. Install another plugin (ok-plugin) -> .packed migrates cleanly and both plugins load
      const withOk = await manager.add(okTarball);
      assert.equal(withOk.length, 2);
      const loadedBoth = await loadActivePlugins(manager);
      assert.deepEqual(loadedBoth.failures, []);
      assert.equal(loadedBoth.plugins.length, 2);
      const gitPlugin = loadedBoth.plugins.find((p) => p.id === "fixture-versioned");
      assert.equal(await markerOf(gitPlugin!.provider), "from-git");

      // 4. Switch Git plugin back to v1 tarball -> source updates, git metadata cleared, .packed cleaned up
      const backToTarball = await manager.add(v1Tarball);
      const switched = backToTarball.find((p) => p.name === "@viate-test/versioned-plugin");
      assert.equal(switched?.source, v1Tarball);
      assert.equal(switched?.git, undefined);
      const switchedGen = (await readState(dataDir)).activeGeneration!;
      assert.equal(await exists(join(generationDir(dataDir, switchedGen), ".packed")), false);

      // 5. Reinstall Git plugin, then remove it -> .packed is cleaned up on remove
      await manager.add(`git+file://${repo.bareDir}`);
      await manager.remove("@viate-test/versioned-plugin");
      const removedGen = (await readState(dataDir)).activeGeneration!;
      assert.equal(await exists(join(generationDir(dataDir, removedGen), ".packed")), false);
      assert.deepEqual((await manager.list()).map((p) => p.name), ["@viate-test/ok-plugin"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps one-time HTTP credentials off disk in flight across clone, commit fetch, and 403 rejection", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-auth-"));
    const dataDir = join(root, "data");
    const secretToken = ["ghp", "onetime", "secret0123456789"].join("_");
    const basicB64 = Buffer.from(`x-access-token:${secretToken}`).toString("base64");
    const expectedAuth = `Basic ${basicB64}`;

    const gitConfigProbe = join(root, "git-config-during-build.txt");
    const repo = await createGitPluginRepo(join(root, "repo"), {
      name: "@viate-test/git-authed",
      version: "0.0.0",
      id: "git-authed",
      entry: "dist/index.js",
      prebuilt: false,
      buildScriptName: "build",
      marker: "authed-v1",
      extraPackageFields: {
        scripts: {
          build: `node -e "const fs=require('node:fs'); fs.writeFileSync('${gitConfigProbe.replace(/\\/g, "\\\\")}', fs.readFileSync('.git/config','utf8')); fs.mkdirSync('dist',{recursive:true}); fs.copyFileSync('src/entry.mjs','dist/index.js');"`,
        },
      },
    });
    await run("git", ["update-server-info"], repo.bareDir);

    const observedAuthHeaders: Array<string | undefined> = [];
    let inFlightInspections = 0;
    let inFlightLeakDetected = false;
    const server = await startDumbGitHttpServer(
      repo.bareDir,
      async (reqUrl, authHeader) => {
        observedAuthHeaders.push(authHeader);
        inFlightInspections += 1;
        // Inspect the entire dataDir (including plugins/.git-build-*/repo/.git/config)
        // IN FLIGHT before the server sends any response!
        if (
          (await dirContainsString(dataDir, secretToken)) ||
          (await dirContainsString(dataDir, basicB64))
        ) {
          inFlightLeakDetected = true;
        }
        if (reqUrl.startsWith("/forbidden.git")) {
          return 403;
        }
        if (reqUrl.startsWith("/denied.git")) {
          return 401;
        }
        return authHeader === expectedAuth ? 200 : 401;
      },
    );

    try {
      const manager = new PluginManager({ dataDir });

      // 1. Success install with embedded one-time token + #main over HTTP
      const authedUrl = `http://x-access-token:${secretToken}@127.0.0.1:${server.port}/repo.git#main`;
      const installed = await manager.add(authedUrl);
      assert.equal(installed.length, 1);
      assert.equal(installed[0]?.source, `http://127.0.0.1:${server.port}/repo.git`);
      assert.equal(installed[0]?.git?.url, `http://127.0.0.1:${server.port}/repo.git`);
      assert.equal(installed[0]?.git?.ref, "main");
      assert.ok(observedAuthHeaders.includes(expectedAuth));
      assert.ok(inFlightInspections > 0, "expected in-flight disk inspection to run");
      assert.equal(inFlightLeakDetected, false, "credentials leaked to disk during clone");
      assert.equal(JSON.stringify(installed).includes(secretToken), false);
      assert.equal(JSON.stringify(installed).includes(basicB64), false);

      const capturedGitConfig = await readFile(gitConfigProbe, "utf8");
      assert.equal(capturedGitConfig.includes(secretToken), false);
      assert.equal(capturedGitConfig.includes(basicB64), false);

      const rawState = await readFile(statePath(dataDir), "utf8");
      assert.equal(rawState.includes(secretToken), false);
      assert.equal(await dirContainsString(dataDir, secretToken), false);
      assert.equal(await dirContainsString(dataDir, basicB64), false);
      assert.equal(await hasStaleGitBuildDirs(dataDir), false);

      const loaded = await loadActivePlugins(manager);
      assert.deepEqual(loaded.failures, []);
      assert.equal(await markerOf(loaded.plugins[0]!.provider), "authed-v1");

      // 2. Explicit commit SHA fetch path (git init + remote add + fetch) also keeps credentials off disk
      const commitInspectionsBefore = inFlightInspections;
      const commitUrl = `http://x-access-token:${secretToken}@127.0.0.1:${server.port}/repo.git#${repo.headCommit}`;
      const installedBySha = await manager.add(commitUrl);
      assert.equal(installedBySha[0]?.git?.ref, repo.headCommit);
      assert.equal(installedBySha[0]?.git?.commit, repo.headCommit);
      assert.ok(inFlightInspections > commitInspectionsBefore);
      assert.equal(inFlightLeakDetected, false, "credentials leaked to disk during commit fetch");
      assert.equal(await dirContainsString(dataDir, secretToken), false);
      assert.equal(await dirContainsString(dataDir, basicB64), false);

      // 3. Update without persisted token fails auth cleanly and keeps live generation intact
      const beforeUpdate = await readState(dataDir);
      await assert.rejects(
        () => manager.update("@viate-test/git-authed"),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message.includes(secretToken), false);
          assert.equal(error.message.includes(basicB64), false);
          return true;
        },
      );
      assert.equal((await readState(dataDir)).activeGeneration, beforeUpdate.activeGeneration);

      // 4. 403 rejection path with embedded token + #main keeps credentials off disk in flight and after error
      const forbiddenInspectionsBefore = inFlightInspections;
      const forbiddenUrl = `http://x-access-token:${secretToken}@127.0.0.1:${server.port}/forbidden.git#main`;
      await assert.rejects(
        () => manager.add(forbiddenUrl),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message.includes(secretToken), false);
          assert.equal(error.message.includes(basicB64), false);
          assert.equal(error.message.includes("x-access-token:"), false);
          return true;
        },
      );
      assert.ok(inFlightInspections > forbiddenInspectionsBefore);
      assert.equal(inFlightLeakDetected, false, "credentials leaked to disk during 403 rejection");
      assert.equal(await dirContainsString(dataDir, secretToken), false);
      assert.equal(await dirContainsString(dataDir, basicB64), false);
      assert.equal(await hasStaleGitBuildDirs(dataDir), false);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("distinguishes local git repos from plain non-git directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "viate-git-local-detect-"));
    try {
      const plainDir = join(root, "plain");
      await mkdir(plainDir, { recursive: true });
      await writeFile(join(plainDir, "package.json"), JSON.stringify({ name: "plain", version: "1.0.0" }));
      assert.equal(await resolveGitSource(plainDir), null);

      const repo = await createGitPluginRepo(join(root, "repo"), {
        name: "@viate-test/local-repo",
        version: "1.0.0",
        id: "local-repo",
        entry: "dist/index.js",
        prebuilt: true,
        marker: "local",
      });
      const resolvedBare = await resolveGitSource(repo.bareDir);
      assert.equal(resolvedBare?.cloneUrl, `file://${repo.bareDir}`);
      const resolvedWork = await resolveGitSource(repo.workDir);
      assert.equal(resolvedWork?.cloneUrl, `file://${repo.workDir}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

type RepoPluginSpec = {
  name: string;
  version: string;
  id: string;
  entry: string | null;
  prebuilt: boolean;
  buildScriptName?: "build" | "prepack" | "prepare" | null;
  marker: string;
  extraPackageFields?: Record<string, unknown>;
};

async function createGitPluginRepo(
  baseDir: string,
  spec: RepoPluginSpec,
): Promise<{ bareDir: string; workDir: string; headCommit: string }> {
  const bareDir = `${baseDir}.git`;
  const workDir = `${baseDir}-work`;
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await run("git", ["init", "--bare", "--initial-branch=main"], bareDir);
  await run("git", ["init", "--initial-branch=main"], workDir);
  await configureGitUser(workDir);
  await run("git", ["remote", "add", "origin", bareDir], workDir);

  const headCommit = await pushPluginCommit(workDir, spec);
  return { bareDir, workDir, headCommit };
}

async function pushPluginCommit(workDir: string, spec: RepoPluginSpec, branch = "main"): Promise<string> {
  await writePluginFiles(workDir, spec);
  await run("git", ["add", "-A"], workDir);
  await run("git", ["commit", "-m", `commit ${spec.marker}`], workDir);
  await run("git", ["push", "-u", "origin", branch], workDir);
  return (await run("git", ["rev-parse", "HEAD"], workDir)).trim();
}

async function writePluginFiles(dir: string, spec: RepoPluginSpec): Promise<void> {
  await mkdir(dir, { recursive: true });
  const entryCode = [
    'import { definePlugin } from "@viateai/sdk";',
    `export default definePlugin({`,
    `  id: ${JSON.stringify(spec.id)},`,
    `  register(ctx) {`,
    `    ctx.registerProvider({`,
    `      id: ${JSON.stringify(spec.id)},`,
    `      async chatCompletions() {`,
    `        return { upstreamModel: ${JSON.stringify(spec.marker)}, response: new Response("{}") };`,
    `      },`,
    `    });`,
    `  },`,
    `});`,
    "",
  ].join("\n");

  const scripts: Record<string, string> = {};
  if (spec.buildScriptName) {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "entry.mjs"), entryCode, "utf8");
    scripts[spec.buildScriptName] =
      'node -e "const fs=require(\'node:fs\'); fs.mkdirSync(\'dist\',{recursive:true}); fs.copyFileSync(\'src/entry.mjs\',\'dist/index.js\');"';
  }
  if (spec.prebuilt) {
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist", "index.js"), entryCode, "utf8");
  } else {
    await rm(join(dir, "dist"), { recursive: true, force: true });
    await writeFile(join(dir, ".gitignore"), "dist/\nnode_modules/\n", "utf8");
  }

  const extra = spec.extraPackageFields ?? {};
  const extraScripts =
    extra.scripts && typeof extra.scripts === "object" ? (extra.scripts as Record<string, string>) : {};
  const pkg: Record<string, unknown> = {
    name: spec.name,
    version: spec.version,
    type: "module",
    files: ["dist"],
    peerDependencies: { "@viateai/sdk": "^2.0.0" },
    ...extra,
    ...(spec.entry !== null ? { viate: { id: spec.id, entry: spec.entry } } : {}),
  };
  const mergedScripts = { ...scripts, ...extraScripts };
  if (Object.keys(mergedScripts).length > 0) {
    pkg.scripts = mergedScripts;
  } else {
    delete pkg.scripts;
  }
  await writeFile(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
}

async function createMultiRefGitRepo(baseDir: string): Promise<{
  bareDir: string;
  commitV1: string;
  commitMain: string;
  commitFeature: string;
}> {
  const repo = await createGitPluginRepo(baseDir, {
    name: "@viate-test/git-refs",
    version: "1.0.0",
    id: "git-refs",
    entry: "dist/index.js",
    prebuilt: false,
    buildScriptName: "build",
    marker: "v1-tag",
  });
  await run("git", ["tag", "v1.0.0"], repo.workDir);
  await run("git", ["push", "origin", "v1.0.0"], repo.workDir);
  const commitV1 = repo.headCommit;

  // Add a subdir package + updated root on main
  await writePluginFiles(join(repo.workDir, "packages", "sub-plugin"), {
    name: "@viate-test/git-sub",
    version: "1.0.0",
    id: "git-sub",
    entry: "dist/index.js",
    prebuilt: false,
    buildScriptName: "build",
    marker: "from-subdir",
  });
  const commitMain = await pushPluginCommit(repo.workDir, {
    name: "@viate-test/git-refs",
    version: "1.0.0",
    id: "git-refs",
    entry: "dist/index.js",
    prebuilt: false,
    buildScriptName: "build",
    marker: "main-head",
  });

  // Feature branch
  await run("git", ["checkout", "-b", "feature/alt"], repo.workDir);
  const commitFeature = await pushPluginCommit(
    repo.workDir,
    {
      name: "@viate-test/git-refs",
      version: "1.0.0",
      id: "git-refs",
      entry: "dist/index.js",
      prebuilt: false,
      buildScriptName: "build",
      marker: "feature-branch",
    },
    "feature/alt",
  );

  return { bareDir: repo.bareDir, commitV1, commitMain, commitFeature };
}

async function createSymlinkEscapeGitRepo(baseDir: string): Promise<{ bareDir: string }> {
  const bareDir = `${baseDir}.git`;
  const workDir = `${baseDir}-work`;
  await mkdir(bareDir, { recursive: true });
  await mkdir(join(workDir, "dist"), { recursive: true });
  await run("git", ["init", "--bare", "--initial-branch=main"], bareDir);
  await run("git", ["init", "--initial-branch=main"], workDir);
  await configureGitUser(workDir);
  await run("git", ["remote", "add", "origin", bareDir], workDir);
  await writeFile(
    join(workDir, "package.json"),
    `${JSON.stringify({ name: "@viate-test/sym-escape", version: "1.0.0", type: "module", viate: { id: "sym-escape", entry: "dist/index.js" } }, null, 2)}\n`,
  );
  await symlink("/etc/hosts", join(workDir, "dist", "index.js"));
  await run("git", ["add", "-A"], workDir);
  await run("git", ["commit", "-m", "symlink escape"], workDir);
  await run("git", ["push", "-u", "origin", "main"], workDir);
  return { bareDir };
}

async function createParentSymlinkEscapeGitRepo(
  baseDir: string,
  outsideTargetDir: string,
  buildProbePath: string,
): Promise<{ bareDir: string }> {
  const bareDir = `${baseDir}.git`;
  const workDir = `${baseDir}-work`;
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await run("git", ["init", "--bare", "--initial-branch=main"], bareDir);
  await run("git", ["init", "--initial-branch=main"], workDir);
  await configureGitUser(workDir);
  await run("git", ["remote", "add", "origin", bareDir], workDir);
  await writeFile(
    join(workDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@viate-test/parent-sym-escape",
        version: "1.0.0",
        type: "module",
        viate: { id: "parent-sym-escape", entry: "dist/index.js" },
        scripts: {
          build: `node -e "const fs=require('node:fs'); fs.writeFileSync('${buildProbePath.replace(/\\/g, "\\\\")}', 'ran'); fs.writeFileSync('dist/index.js', 'escaped');"`,
        },
      },
      null,
      2,
    )}\n`,
  );
  await symlink(outsideTargetDir, join(workDir, "dist"));
  await run("git", ["add", "-A"], workDir);
  await run("git", ["commit", "-m", "parent symlink escape"], workDir);
  await run("git", ["push", "-u", "origin", "main"], workDir);
  return { bareDir };
}

async function createDanglingSymlinkGitRepo(
  baseDir: string,
  kind: "entry" | "parent",
  missingTarget: string,
  buildProbePath: string,
): Promise<{ bareDir: string }> {
  const bareDir = `${baseDir}.git`;
  const workDir = `${baseDir}-work`;
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await run("git", ["init", "--bare", "--initial-branch=main"], bareDir);
  await run("git", ["init", "--initial-branch=main"], workDir);
  await configureGitUser(workDir);
  await run("git", ["remote", "add", "origin", bareDir], workDir);
  await writeFile(
    join(workDir, "package.json"),
    `${JSON.stringify(
      {
        name: `@viate-test/dangling-${kind}`,
        version: "1.0.0",
        type: "module",
        viate: { id: `dangling-${kind}`, entry: "dist/index.js" },
        scripts: {
          build: `node -e "const fs=require('node:fs'); fs.writeFileSync('${buildProbePath.replace(/\\/g, "\\\\")}', 'ran'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/index.js', 'escaped');"`,
        },
      },
      null,
      2,
    )}\n`,
  );
  if (kind === "entry") {
    await mkdir(join(workDir, "dist"), { recursive: true });
    await symlink(missingTarget, join(workDir, "dist", "index.js"));
  } else {
    await symlink(missingTarget, join(workDir, "dist"));
  }
  await run("git", ["add", "-A"], workDir);
  await run("git", ["commit", "-m", `dangling ${kind} symlink`], workDir);
  await run("git", ["push", "-u", "origin", "main"], workDir);
  return { bareDir };
}

async function createHookProbeDep(srcDir: string, packDir: string, probeDir: string): Promise<string> {
  await mkdir(srcDir, { recursive: true });
  await mkdir(packDir, { recursive: true });
  await writeFile(
    join(srcDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@viate-test/hook-dep",
        version: "1.0.0",
        scripts: {
          preinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(join(probeDir, "dep-preinstall.txt"))}, 'ran')"`,
          postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(join(probeDir, "dep-postinstall.txt"))}, 'ran')"`,
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(srcDir, "index.js"), "export const ok = true;\n");
  const out = await run("npm", ["pack", "--pack-destination", packDir], srcDir);
  return join(packDir, out.trim().split("\n").at(-1)!);
}

async function createMissingEntryTarball(srcDir: string, packDir: string): Promise<string> {
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(srcDir, "package.json"),
    `${JSON.stringify({ name: "@viate-test/missing-entry", version: "1.0.0", type: "module", viate: { id: "missing", entry: "dist/index.js" } }, null, 2)}\n`,
  );
  const out = await run("npm", ["pack", "--pack-destination", packDir], srcDir);
  return join(packDir, out.trim().split("\n").at(-1)!);
}

async function startDumbGitHttpServer(
  bareDir: string,
  authorize: (url: string, authHeader: string | undefined) => number | Promise<number>,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const reqUrl = req.url ?? "/";
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const status = await authorize(reqUrl, authHeader);
    if (status !== 200) {
      res.writeHead(
        status,
        status === 401 ? { "www-authenticate": 'Basic realm="git"' } : undefined,
      );
      res.end(status === 403 ? "forbidden" : "unauthorized");
      return;
    }
    const cleanPath = reqUrl.split("?")[0]!.replace(/^\/repo\.git/, "");
    const target = resolve(bareDir, `.${cleanPath}`);
    if (!target.startsWith(resolve(bareDir))) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    try {
      const content = await readFile(target);
      res.writeHead(200);
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    close: () => new Promise<void>((resolveClose, rejectClose) => server.close((err) => (err ? rejectClose(err) : resolveClose()))),
  };
}

async function configureGitUser(cwd: string): Promise<void> {
  await run("git", ["config", "user.email", "test@viate.local"], cwd);
  await run("git", ["config", "user.name", "Viate Test"], cwd);
}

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
  const { promise, resolve: resolvePromise, reject } = Promise.withResolvers<string>();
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
      resolvePromise(stdout);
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

async function hasStaleGitBuildDirs(dataDir: string): Promise<boolean> {
  try {
    const entries = await readdir(pluginRoot(dataDir));
    return entries.some((name) => name.startsWith(".git-build-") || name === "work");
  } catch {
    return false;
  }
}

async function dirContainsString(dir: string, needle: string): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await dirContainsString(full, needle)) return true;
    } else if (entry.isFile()) {
      const content = await readFile(full, "utf8").catch(() => "");
      if (content.includes(needle)) return true;
    }
  }
  return false;
}
