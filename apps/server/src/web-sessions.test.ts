import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildApp, type App } from "./app.js";
import { AdminStore } from "./store.js";

const ORIGIN_HEADERS = { host: "localhost", origin: "http://localhost" };
const EMPTY_PLUGIN_MANAGER = {
  list: async () => [],
  add: async () => [],
  update: async () => [],
  remove: async () => [],
};

type WebSessionFixture = {
  cookie: string;
  token: string;
  csrf: string;
};

async function openServer(dataDir: string): Promise<{ store: AdminStore; app: App }> {
  const store = await AdminStore.open(dataDir);
  const app = await buildApp({
    logger: false,
    store,
    adminUiDist: dataDir,
    pluginManager: EMPTY_PLUGIN_MANAGER,
  });
  return { store, app };
}

async function createTempEnv(t: test.TestContext): Promise<{
  dataDir: string;
  current: { store: AdminStore; app: App };
  restart(): Promise<{ store: AdminStore; app: App }>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), "viate-web-sessions-"));
  await writeFile(join(dataDir, "index.html"), "<title>Viate Console Test Fixture</title>");
  let current = await openServer(dataDir);
  t.after(async () => {
    await current.app.close();
    current.store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir,
    get current() {
      return current;
    },
    async restart() {
      await current.app.close();
      current.store.close();
      current = await openServer(dataDir);
      return current;
    },
  };
}

function runAdminAccess(dataDir: string, command: "grant" | "revoke", userId: string, email: string): void {
  const args = ["--import", "tsx", fileURLToPath(new URL("./admin-access.ts", import.meta.url))];
  const result = spawnSync(process.execPath, [...args, command, userId, email], {
    env: { ...process.env, VIATE_DATA_DIR: dataDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function extractSession(response: { headers: Record<string, unknown>; json: () => unknown }): WebSessionFixture {
  const raw = response.headers["set-cookie"];
  const header = Array.isArray(raw) ? raw.find((item) => String(item).startsWith("viate_web=")) : raw;
  assert.ok(typeof header === "string" && header.startsWith("viate_web="), "expected viate_web cookie");
  const cookie = header.split(";", 1)[0]!;
  const token = decodeURIComponent(cookie.slice("viate_web=".length));
  const body = response.json() as { csrf: string };
  assert.ok(typeof body.csrf === "string" && body.csrf.length > 0, "expected csrf token");
  return { cookie, token, csrf: body.csrf };
}

async function login(app: App, email: string, password: string, cookie?: string): Promise<WebSessionFixture> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: {
      ...ORIGIN_HEADERS,
      ...(cookie ? { cookie } : {}),
    },
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200, response.body);
  return extractSession(response);
}

function readWebSessionRows(dataDir: string): Array<{
  token_hash: string;
  user_id: string;
  password_version: number;
  csrf: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}> {
  const db = new DatabaseSync(join(dataDir, "viate.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM web_sessions").all() as Array<{
      token_hash: string;
      user_id: string;
      password_version: number;
      csrf: string;
      created_at: string;
      expires_at: string;
      revoked_at: string | null;
    }>;
  } finally {
    db.close();
  }
}

test("persists web sessions and CSRF across restarts without storing plaintext cookies", async (t) => {
  const env = await createTempEnv(t);
  const admin = env.current.store.createUser({
    email: "admin@example.test",
    name: "Admin",
    password: "admin-password-1",
  });
  runAdminAccess(env.dataDir, "grant", admin.id, admin.email);
  const customer = env.current.store.createUser({
    email: "customer@example.test",
    name: "Customer",
    password: "customer-password-1",
  });
  const channel = env.current.store.createChannel({ name: "Default", ratio: "1", rule: { kind: "all" } });
  env.current.store.setUserChannels(customer.id, [channel.id]);

  const adminSession = await login(env.current.app, admin.email, "admin-password-1");
  const customerSession = await login(env.current.app, customer.email, "customer-password-1");

  const storedRows = readWebSessionRows(env.dataDir);
  assert.equal(storedRows.length, 2);
  for (const row of storedRows) {
    assert.match(row.token_hash, /^[0-9a-f]{64}$/);
    assert.notEqual(row.token_hash, adminSession.token);
    assert.notEqual(row.token_hash, customerSession.token);
    assert.equal(JSON.stringify(row).includes(adminSession.token), false);
    assert.equal(JSON.stringify(row).includes(customerSession.token), false);
  }

  await env.restart();

  const adminSessionRes = await env.current.app.inject({
    url: "/api/auth/session",
    headers: { cookie: adminSession.cookie },
  });
  assert.equal(adminSessionRes.statusCode, 200);
  assert.equal(adminSessionRes.json().csrf, adminSession.csrf);
  assert.equal(adminSessionRes.json().canAdmin, true);

  const adminPageRes = await env.current.app.inject({
    url: "/admin",
    headers: { cookie: adminSession.cookie },
  });
  assert.equal(adminPageRes.statusCode, 200);

  const customerAdminPageRes = await env.current.app.inject({
    url: "/admin",
    headers: { cookie: customerSession.cookie },
  });
  assert.equal(customerAdminPageRes.statusCode, 302);

  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: adminSession.cookie } })).statusCode,
    200,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: customerSession.cookie } })).statusCode,
    200,
  );

  // Direct write using pre-restart CSRF token succeeds without refreshing /api/auth/session.
  const adminWrite = await env.current.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${customer.id}`,
    headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": adminSession.csrf },
    payload: { name: "Renamed Customer" },
  });
  assert.equal(adminWrite.statusCode, 200);
  assert.equal(adminWrite.json().user.name, "Renamed Customer");

  const portalWrite = await env.current.app.inject({
    method: "POST",
    url: "/api/portal/keys",
    headers: { ...ORIGIN_HEADERS, cookie: customerSession.cookie, "x-viate-csrf": customerSession.csrf },
    payload: { name: "post-restart-key", channelId: channel.id },
  });
  assert.equal(portalWrite.statusCode, 200);

  // CSRF and same-origin protections remain enforced after restart.
  assert.equal(
    (
      await env.current.app.inject({
        method: "PATCH",
        url: `/api/admin/users/${customer.id}`,
        headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie },
        payload: { name: "Missing CSRF" },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await env.current.app.inject({
        method: "PATCH",
        url: `/api/admin/users/${customer.id}`,
        headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": "wrong-token" },
        payload: { name: "Wrong CSRF" },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await env.current.app.inject({
        method: "PATCH",
        url: `/api/admin/users/${customer.id}`,
        headers: {
          host: "localhost",
          origin: "https://evil.example",
          cookie: adminSession.cookie,
          "x-viate-csrf": adminSession.csrf,
        },
        payload: { name: "Cross Origin" },
      })
    ).statusCode,
    403,
  );
});

test("logout and same-browser re-login revoke old sessions across restarts without affecting other devices", async (t) => {
  const env = await createTempEnv(t);
  const user = env.current.store.createUser({
    email: "multi@example.test",
    name: "Multi Device",
    password: "password-1234",
  });

  const deviceA1 = await login(env.current.app, user.email, "password-1234");
  const deviceB = await login(env.current.app, user.email, "password-1234");

  // Re-login on device A carrying its old cookie revokes only deviceA1.
  const deviceA2 = await login(env.current.app, user.email, "password-1234", deviceA1.cookie);
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: deviceA1.cookie } })).statusCode,
    401,
  );

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: deviceA1.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: deviceA2.cookie } })).statusCode,
    200,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: deviceB.cookie } })).statusCode,
    200,
  );

  const logoutRes = await env.current.app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { ...ORIGIN_HEADERS, cookie: deviceA2.cookie, "x-viate-csrf": deviceA2.csrf },
  });
  assert.equal(logoutRes.statusCode, 200);
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: deviceA2.cookie } })).statusCode,
    401,
  );

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: deviceA2.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: deviceB.cookie } })).statusCode,
    200,
  );
});

test("password change and admin password reset invalidate all user sessions across restarts", async (t) => {
  const env = await createTempEnv(t);
  const admin = env.current.store.createUser({
    email: "ops@example.test",
    name: "Ops",
    password: "ops-password-1",
  });
  runAdminAccess(env.dataDir, "grant", admin.id, admin.email);
  const user = env.current.store.createUser({
    email: "alice@example.test",
    name: "Alice",
    password: "alice-password-1",
  });

  const adminSession = await login(env.current.app, admin.email, "ops-password-1");
  const alice1 = await login(env.current.app, user.email, "alice-password-1");
  const alice2 = await login(env.current.app, user.email, "alice-password-1");

  const changed = await env.current.app.inject({
    method: "POST",
    url: "/api/portal/password",
    headers: { ...ORIGIN_HEADERS, cookie: alice1.cookie, "x-viate-csrf": alice1.csrf },
    payload: { currentPassword: "alice-password-1", newPassword: "alice-password-2" },
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: alice1.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: alice2.cookie } })).statusCode,
    401,
  );

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: alice1.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: alice2.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: adminSession.cookie } })).statusCode,
    200,
  );

  // Admin resets non-admin password; all new sessions for Alice are revoked across restart.
  const alice3 = await login(env.current.app, user.email, "alice-password-2");
  const alice4 = await login(env.current.app, user.email, "alice-password-2");
  const reset = await env.current.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${user.id}`,
    headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": adminSession.csrf },
    payload: { password: "alice-password-3" },
  });
  assert.equal(reset.statusCode, 200);

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: alice3.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: alice4.cookie } })).statusCode,
    401,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: adminSession.cookie } })).statusCode,
    200,
  );

  // Admin still cannot reset an account that holds an admin grant.
  const deniedReset = await env.current.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.id}`,
    headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": adminSession.csrf },
    payload: { password: "hacked-password" },
  });
  assert.equal(deniedReset.statusCode, 403);
});

test("account disable returns 403/503/302 across restarts and re-enable does not resurrect old sessions", async (t) => {
  const env = await createTempEnv(t);
  const admin = env.current.store.createUser({
    email: "admin@example.test",
    name: "Admin",
    password: "admin-password-1",
  });
  const peer = env.current.store.createUser({
    email: "peer@example.test",
    name: "Peer",
    password: "peer-password-1",
  });
  runAdminAccess(env.dataDir, "grant", admin.id, admin.email);

  const adminSession = await login(env.current.app, admin.email, "admin-password-1");
  const peerSession = await login(env.current.app, peer.email, "peer-password-1");

  const disablePeer = await env.current.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${peer.id}`,
    headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": adminSession.csrf },
    payload: { status: "disabled" },
  });
  assert.equal(disablePeer.statusCode, 200);

  // Periodic cleanup must keep revoked rows while the account stays disabled.
  env.current.store.pruneRequestLogs();
  await env.restart();

  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: peerSession.cookie } })).statusCode,
    403,
  );
  const peerSessionBody = (
    await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: peerSession.cookie } })
  ).json();
  assert.equal(peerSessionBody.error.message, "user disabled");
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: peerSession.cookie } })).statusCode,
    403,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: peerSession.cookie } })).statusCode,
    403,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/admin", headers: { cookie: peerSession.cookie } })).statusCode,
    302,
  );

  // Re-enabling peer must not resurrect the pre-disable session across restarts.
  const reenablePeer = await env.current.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${peer.id}`,
    headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": adminSession.csrf },
    payload: { status: "active" },
  });
  assert.equal(reenablePeer.statusCode, 200);

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: peerSession.cookie } })).statusCode,
    401,
  );
  assert.equal(
    readWebSessionRows(env.dataDir).some((row) => row.csrf === peerSession.csrf),
    false,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: peerSession.cookie } })).statusCode,
    401,
  );
  const freshPeer = await login(env.current.app, peer.email, "peer-password-1");
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: freshPeer.cookie } })).statusCode,
    200,
  );

  // Disabling the sole active admin returns 503 for /api/admin/* and 302 for /admin across restart.
  const disableAdmin = await env.current.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.id}`,
    headers: { ...ORIGIN_HEADERS, cookie: adminSession.cookie, "x-viate-csrf": adminSession.csrf },
    payload: { status: "disabled" },
  });
  assert.equal(disableAdmin.statusCode, 200);

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: adminSession.cookie } })).statusCode,
    503,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: adminSession.cookie } })).statusCode,
    403,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/admin", headers: { cookie: adminSession.cookie } })).statusCode,
    302,
  );
});

test("admin grant changes apply in real time across restarts without ending portal access", async (t) => {
  const env = await createTempEnv(t);
  const user = env.current.store.createUser({
    email: "grant@example.test",
    name: "Grant User",
    password: "grant-password-1",
  });
  runAdminAccess(env.dataDir, "grant", user.id, user.email);
  const session = await login(env.current.app, user.email, "grant-password-1");

  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: session.cookie } })).statusCode,
    200,
  );

  runAdminAccess(env.dataDir, "revoke", user.id, user.email);
  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: session.cookie } })).statusCode,
    503,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/admin", headers: { cookie: session.cookie } })).statusCode,
    302,
  );
  const portalRes = await env.current.app.inject({ url: "/api/portal/usage", headers: { cookie: session.cookie } });
  assert.equal(portalRes.statusCode, 200);
  const sessionRes = await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: session.cookie } });
  assert.equal(sessionRes.statusCode, 200);
  assert.equal(sessionRes.json().canAdmin, false);

  runAdminAccess(env.dataDir, "grant", user.id, user.email);
  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/admin/users", headers: { cookie: session.cookie } })).statusCode,
    200,
  );
  assert.equal(
    (await env.current.app.inject({ url: "/admin", headers: { cookie: session.cookie } })).statusCode,
    200,
  );
});

test("rejects and lazily deletes expired sessions and prunes expired and re-enabled revoked rows", async (t) => {
  const env = await createTempEnv(t);
  const activeUser = env.current.store.createUser({
    email: "active@example.test",
    name: "Active",
    password: "active-password-1",
  });
  const disabledUser = env.current.store.createUser({
    email: "disabled@example.test",
    name: "Disabled",
    password: "disabled-password-1",
  });

  const expiredByRead = await login(env.current.app, activeUser.email, "active-password-1");
  const expiredByPrune = await login(env.current.app, activeUser.email, "active-password-1");
  const validSession = await login(env.current.app, activeUser.email, "active-password-1");
  const revokedActive = await login(env.current.app, activeUser.email, "active-password-1");
  const revokedDisabled = await login(env.current.app, disabledUser.email, "disabled-password-1");

  env.current.store.updateUser(disabledUser.id, { status: "disabled" });

  const db = new DatabaseSync(join(env.dataDir, "viate.sqlite"));
  try {
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const expiredReadHash = readWebSessionRows(env.dataDir).find((row) => row.csrf === expiredByRead.csrf)!.token_hash;
    const expiredPruneHash = readWebSessionRows(env.dataDir).find((row) => row.csrf === expiredByPrune.csrf)!.token_hash;
    const revokedActiveHash = readWebSessionRows(env.dataDir).find((row) => row.csrf === revokedActive.csrf)!.token_hash;
    db.prepare("UPDATE web_sessions SET expires_at = ? WHERE token_hash = ?").run(pastIso, expiredReadHash);
    db.prepare("UPDATE web_sessions SET expires_at = ? WHERE token_hash = ?").run(pastIso, expiredPruneHash);
    db.prepare("UPDATE web_sessions SET revoked_at = ? WHERE token_hash = ?").run(pastIso, revokedActiveHash);
  } finally {
    db.close();
  }

  await env.restart();
  assert.equal(
    (await env.current.app.inject({ url: "/api/auth/session", headers: { cookie: expiredByRead.cookie } })).statusCode,
    401,
  );
  assert.equal(
    readWebSessionRows(env.dataDir).some((row) => row.csrf === expiredByRead.csrf),
    false,
  );

  env.current.store.pruneRequestLogs();
  const remainingCsrfs = new Set(readWebSessionRows(env.dataDir).map((row) => row.csrf));
  assert.equal(remainingCsrfs.has(expiredByPrune.csrf), false);
  assert.equal(remainingCsrfs.has(revokedActive.csrf), false);
  assert.equal(remainingCsrfs.has(revokedDisabled.csrf), true);
  assert.equal(remainingCsrfs.has(validSession.csrf), true);
});

test("keeps /v1 and viate_oauth isolated from persisted web sessions", async (t) => {
  const env = await createTempEnv(t);
  const user = env.current.store.createUser({
    email: "iso@example.test",
    name: "Iso",
    password: "iso-password-1",
  });
  const webSession = await login(env.current.app, user.email, "iso-password-1");

  // Persisted viate_web cookie must not authenticate /v1.
  assert.equal(
    (await env.current.app.inject({ url: "/v1/models", headers: { cookie: webSession.cookie } })).statusCode,
    401,
  );

  // viate_oauth cookie must not authenticate /api/auth/session.
  assert.equal(
    (
      await env.current.app.inject({
        url: "/api/auth/session",
        headers: { cookie: `viate_oauth=${webSession.token}` },
      })
    ).statusCode,
    401,
  );

  // Unauthenticated /admin redirects to /login?next=/admin.
  const unauthAdmin = await env.current.app.inject({ url: "/admin" });
  assert.equal(unauthAdmin.statusCode, 302);
  assert.equal(unauthAdmin.headers.location, "/login?next=%2Fadmin");
});

test("migrates legacy databases without web_sessions table idempotently", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "viate-web-sessions-legacy-"));
  await writeFile(join(dataDir, "index.html"), "<title>Viate Console Test Fixture</title>");
  let current = await openServer(dataDir);
  t.after(async () => {
    await current.app.close();
    current.store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const user = current.store.createUser({
    email: "legacy@example.test",
    name: "Legacy",
    password: "legacy-password-1",
  });
  const oldSession = await login(current.app, user.email, "legacy-password-1");

  await current.app.close();
  current.store.close();

  const db = new DatabaseSync(join(dataDir, "viate.sqlite"));
  try {
    db.exec("DROP TABLE web_sessions");
  } finally {
    db.close();
  }

  current = await openServer(dataDir);
  assert.equal(readWebSessionRows(dataDir).length, 0);
  assert.equal(
    (await current.app.inject({ url: "/api/auth/session", headers: { cookie: oldSession.cookie } })).statusCode,
    401,
  );
  const fresh = await login(current.app, user.email, "legacy-password-1");
  assert.equal(
    (await current.app.inject({ url: "/api/auth/session", headers: { cookie: fresh.cookie } })).statusCode,
    200,
  );
});
