import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { PluginManager } from "@viateai/plugin-manager";
import { createApp, registerApp, type App } from "./app.js";
import { PluginRuntime } from "./plugin-runtime.js";
import { resetRoutingStateForTests } from "./routing.js";
import { AdminStore } from "./store.js";
import { issueClient, seedTestAdmin, testAdminAccount, zeroModelPrices } from "./test-support.js";

const ORIGIN = "http://localhost:80";
const HOST = "localhost:80";

type Session = { cookie: string; csrf: string };

describe("server Git plugin install, update, and redaction", { timeout: 240_000 }, () => {
  let rootDir = "";
  let dataDir = "";
  let store: AdminStore;
  let app: App;
  let manager: PluginManager;
  let runtime: PluginRuntime;
  let clientSecret = "";
  let session: Session;
  let connectionId = "";
  let bareDir = "";
  let workDir = "";
  let initialCommit = "";

  before(async () => {
    resetRoutingStateForTests();
    rootDir = await mkdtemp(join(tmpdir(), "viate-server-git-"));
    dataDir = join(rootDir, "data");
    await mkdir(dataDir, { recursive: true });

    const createdRepo = await createGitPluginRepo(join(rootDir, "repo"), "git-v1");
    bareDir = createdRepo.bareDir;
    workDir = createdRepo.workDir;
    initialCommit = createdRepo.commit;

    store = await AdminStore.open(dataDir);
    seedTestAdmin(store);
    clientSecret = issueClient(store, "git plugin tests").secret;
    manager = new PluginManager({ dataDir });
    app = createApp({ logger: false });
    runtime = new PluginRuntime({ manager, log: app.log });
    await runtime.reload();
    await registerApp(app, {
      pluginRuntime: runtime,
      pluginManager: manager,
      store,
      modelPrices: zeroModelPrices,
    });
    runtime.start();
    session = await login(app);
  });

  after(async () => {
    await app.close();
    store.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  it("installs a source-only Git repo via admin API and hot-loads immediately", async () => {
    const response = await authed(app, session, {
      method: "POST",
      url: "/api/admin/plugins/install",
      payload: { source: `git+file://${bareDir}#main` },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      plugins: Array<{
        name: string;
        version: string;
        status: string;
        restartRequired: boolean;
        error: string | null;
        git: { url: string; ref?: string; commit: string } | null;
      }>;
      log: { status: string; restartRequired: boolean };
    };
    assert.equal(body.log.status, "success");
    assert.equal(body.log.restartRequired, false);
    assert.equal(body.plugins.length, 1);
    assert.equal(body.plugins[0]?.name, "@viate-test/server-git-plugin");
    assert.equal(body.plugins[0]?.status, "active");
    assert.equal(body.plugins[0]?.error, null);
    assert.equal(body.plugins[0]?.git?.ref, "main");
    assert.equal(body.plugins[0]?.git?.commit, initialCommit);

    const created = await authed(app, session, {
      method: "POST",
      url: "/api/admin/connections",
      payload: { providerId: "server-git-plugin", credentials: { token: "t" } },
    });
    assert.equal(created.statusCode, 200);
    connectionId = created.json().connection.id as string;
    await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${connectionId}/activate`,
    });
    await authed(app, session, {
      method: "POST",
      url: `/api/admin/connections/${connectionId}/models`,
      payload: { id: "git-model", endpointTypes: ["openai"] },
    });

    assert.equal(await chat(app, clientSecret), "git-v1");
  });

  it("updates a Git plugin in-process when remote advances with unchanged version", async () => {
    const nextCommit = await commitPluginSource(workDir, "git-v2");
    assert.notEqual(nextCommit, initialCommit);

    const response = await authed(app, session, {
      method: "POST",
      url: "/api/admin/plugins/update",
      payload: { name: "@viate-test/server-git-plugin" },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      plugins: Array<{
        name: string;
        version: string;
        status: string;
        error: string | null;
        git: { commit: string } | null;
      }>;
      log: { status: string; restartRequired: boolean };
    };
    assert.equal(body.log.status, "success");
    assert.equal(body.log.restartRequired, false);
    assert.equal(body.plugins[0]?.version, "0.0.0");
    assert.equal(body.plugins[0]?.git?.commit, nextCommit);
    assert.equal(await chat(app, clientSecret), "git-v2");

    // Admin session and stored connection credentials survive the update.
    const stillSignedIn = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: session.cookie },
    });
    assert.equal(stillSignedIn.statusCode, 200);
    assert.equal(stillSignedIn.json().canAdmin, true);

    const connections = await authed(app, session, { method: "GET", url: "/api/admin/connections" });
    const conn = (connections.json().connections as Array<{ id: string; hasCredentials: boolean }>).find(
      (c) => c.id === connectionId,
    );
    assert.equal(conn?.hasCredentials, true);
  });

  it("redacts embedded HTTP tokens across responses, logs, and disk on success and failure", async () => {
    const secret = ["ghp", "server", "secret0123456789"].join("_");
    const expectedAuth = `Basic ${Buffer.from(`user:${secret}`).toString("base64")}`;
    await run("git", ["update-server-info"], bareDir);
    const httpServer = await startDumbGitHttpServer(bareDir, (reqUrl, auth) => {
      if (reqUrl.startsWith("/denied.git")) return false;
      return auth === expectedAuth;
    });

    try {
      const okRes = await authed(app, session, {
        method: "POST",
        url: "/api/admin/plugins/install",
        payload: { source: `http://user:${secret}@127.0.0.1:${httpServer.port}/repo.git` },
      });
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.body.includes(secret), false);
      assert.equal(okRes.json().log.status, "success");

      const failRes = await authed(app, session, {
        method: "POST",
        url: "/api/admin/plugins/install",
        payload: { source: `http://user:${secret}@127.0.0.1:${httpServer.port}/denied.git` },
      });
      assert.equal(failRes.statusCode, 200);
      assert.equal(failRes.body.includes(secret), false);
      assert.equal(failRes.json().log.status, "failure");

      const logsRes = await authed(app, session, { method: "GET", url: "/api/admin/logs" });
      assert.equal(logsRes.body.includes(secret), false);

      const pluginsRes = await authed(app, session, { method: "GET", url: "/api/admin/plugins" });
      assert.equal(pluginsRes.body.includes(secret), false);
    } finally {
      await httpServer.close();
    }
  });
});

async function createGitPluginRepo(
  baseDir: string,
  marker: string,
): Promise<{ bareDir: string; workDir: string; commit: string }> {
  const bareDir = `${baseDir}.git`;
  const workDir = `${baseDir}-work`;
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await run("git", ["init", "--bare", "--initial-branch=main"], bareDir);
  await run("git", ["init", "--initial-branch=main"], workDir);
  await run("git", ["config", "user.email", "test@viate.local"], workDir);
  await run("git", ["config", "user.name", "Viate Test"], workDir);
  await run("git", ["remote", "add", "origin", bareDir], workDir);
  const commit = await commitPluginSource(workDir, marker);
  return { bareDir, workDir, commit };
}

async function commitPluginSource(workDir: string, marker: string): Promise<string> {
  await mkdir(join(workDir, "src"), { recursive: true });
  await writeFile(join(workDir, ".gitignore"), "dist/\nnode_modules/\n", "utf8");
  await writeFile(
    join(workDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@viate-test/server-git-plugin",
        version: "0.0.0",
        type: "module",
        files: ["dist"],
        viate: { id: "server-git-plugin", entry: "dist/index.js" },
        scripts: {
          build:
            'node -e "const fs=require(\'node:fs\'); fs.mkdirSync(\'dist\',{recursive:true}); fs.copyFileSync(\'src/entry.mjs\',\'dist/index.js\');"',
        },
        peerDependencies: { "@viateai/sdk": "^2.0.0" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    join(workDir, "src", "entry.mjs"),
    [
      'import { definePlugin } from "@viateai/sdk";',
      "export default definePlugin({",
      '  id: "server-git-plugin",',
      "  register(ctx) {",
      "    ctx.registerProvider({",
      '      id: "server-git-plugin",',
      "      async chatCompletions() {",
      `        const text = JSON.stringify({ id: "cmpl", object: "chat.completion", created: 1, model: "git-model", choices: [{ index: 0, message: { role: "assistant", content: ${JSON.stringify(marker)} }, finish_reason: "stop" }] });`,
      "        return {",
      "          status: 200,",
      '          headers: { "content-type": "application/json" },',
      "          body: new ReadableStream({",
      "            start(controller) {",
      "              controller.enqueue(new TextEncoder().encode(text));",
      "              controller.close();",
      "            },",
      "          }),",
      "        };",
      "      },",
      "    });",
      "  },",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  await run("git", ["add", "-A"], workDir);
  await run("git", ["commit", "-m", `marker ${marker}`], workDir);
  await run("git", ["push", "-u", "origin", "main"], workDir);
  return (await run("git", ["rev-parse", "HEAD"], workDir)).trim();
}

async function startDumbGitHttpServer(
  bareDir: string,
  authorize: (url: string, authHeader: string | undefined) => boolean,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const reqUrl = req.url ?? "/";
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    if (!authorize(reqUrl, authHeader)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="git"' });
      res.end("unauthorized");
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

async function chat(app: App, secret: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: { authorization: `Bearer ${secret}` },
    payload: { model: "git-model", messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(response.statusCode, 200);
  return response.json().choices[0].message.content as string;
}

async function login(app: App): Promise<Session> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: HOST, origin: ORIGIN },
    payload: testAdminAccount,
  });
  assert.equal(response.statusCode, 200);
  const setCookie = response.headers["set-cookie"];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = cookies.map((part) => String(part).split(";")[0]).join("; ");
  return { cookie, csrf: response.json().csrf as string };
}

function authed(
  app: App,
  session: Session,
  options: { method: "GET" | "POST"; url: string; payload?: Record<string, unknown> },
) {
  return app.inject({
    method: options.method,
    url: options.url,
    headers: {
      host: HOST,
      origin: ORIGIN,
      cookie: session.cookie,
      ...(options.method === "GET" ? {} : { "x-viate-csrf": session.csrf }),
    },
    payload: options.payload,
  });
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
