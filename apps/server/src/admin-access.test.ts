import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { AdminStore } from "./store.js";

test("ops revoke and account disable stop management access for existing Web sessions", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "viate-admin-access-"));
  const store = await AdminStore.open(dataDir);
  const empty = async () => [];
  const app = await buildApp({ logger: false, store, pluginManager: { list: empty, add: empty, update: empty, remove: empty } });
  t.after(async () => {
    await app.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const operator = { email: "运营@example.test", password: " exact 口令 🔑 " };
  const peer = { email: "peer@example.test", password: "peer-test-password" };
  const a = store.createUser({ ...operator, name: "Operator" });
  const b = store.createUser({ ...peer, name: "Peer" });
  const args = ["--import", "tsx", fileURLToPath(new URL("./admin-access.ts", import.meta.url))];
  const ops = (command: string, id: string, email: string) => spawnSync(process.execPath, [...args, command, id, email], {
    env: { ...process.env, VIATE_DATA_DIR: dataDir },
    encoding: "utf8",
  });
  assert.equal(ops("grant", a.id, b.email).status, 1);
  assert.equal((await app.inject("/api/admin/users")).statusCode, 503);
  const grantA = ops("grant", a.id, " 运营@EXAMPLE.TEST ");
  assert.equal(grantA.status, 0, grantA.stderr);
  const grantB = ops("grant", b.id, b.email);
  assert.equal(grantB.status, 0, grantB.stderr);

  const origin = { host: "localhost", origin: "http://localhost" };
  async function login(account: typeof operator) {
    return app.inject({ method: "POST", url: "/api/auth/login", headers: origin, payload: account });
  }
  const authA = await login(operator);
  const authB = await login(peer);
  assert.equal(authA.statusCode, 200);
  assert.equal(authB.statusCode, 200);
  const authHeaders = (response: typeof authA) => ({
    ...origin,
    cookie: String(response.headers["set-cookie"]).split(";", 1)[0],
    "x-viate-csrf": response.json().csrf,
  });
  const aHeaders = authHeaders(authA);
  const bHeaders = authHeaders(authB);
  const initial = await app.inject({ url: "/api/admin/users", headers: aHeaders });
  assert.equal(initial.statusCode, 200);
  assert.equal((await app.inject({ url: "/api/admin/users", headers: bHeaders })).statusCode, 200);
  const revokeA = ops("revoke", a.id, operator.email);
  assert.equal(revokeA.status, 0, revokeA.stderr);

  const write = { method: "PATCH", url: `/api/admin/users/${a.id}`, payload: { name: "Updated" } } as const;
  assert.equal((await app.inject({ url: "/api/admin/users", headers: aHeaders })).statusCode, 403);
  assert.equal((await app.inject({ ...write, headers: aHeaders })).statusCode, 403);
  assert.deepEqual((await app.inject({ url: "/api/admin/users", headers: bHeaders })).json(), initial.json());
  const portal = await app.inject({ url: "/api/portal/usage", headers: aHeaders });
  assert.equal(portal.statusCode, 200);
  assert.equal(portal.json().user.id, a.id);
  const again = await login(operator);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().canAdmin, false);

  const disable = await app.inject({
    method: "PATCH", url: `/api/admin/users/${b.id}`, headers: bHeaders, payload: { status: "disabled" },
  });
  assert.equal(disable.statusCode, 200);
  assert.equal((await app.inject({ url: "/api/admin/users", headers: bHeaders })).statusCode, 503);
  assert.equal((await app.inject({ url: "/api/portal/usage", headers: bHeaders })).statusCode, 403);
  assert.equal((await login(peer)).statusCode, 403);
  const reject = ops("grant", b.id, peer.email);
  assert.equal(reject.status, 1);
  assert.match(reject.stderr, /disabled account/);
});

for (const scenario of ["password change before first grant", "password reset between revoke and regrant"] as const) {
  test(`pre-rotation Web sessions stay invalid after ${scenario}`, async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "viate-admin-rotation-"));
    const store = await AdminStore.open(dataDir);
    await writeFile(join(dataDir, "index.html"), "<title>Viate Console Test Fixture</title>");
    const empty = async () => [];
    const app = await buildApp({
      logger: false, store, adminUiDist: dataDir,
      pluginManager: { list: empty, add: empty, update: empty, remove: empty },
    });
    t.after(async () => {
      await app.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const account = { email: "运营@example.test", name: "Operator", password: " old password " };
    const operator = store.createUser(account);
    const otherAccount = { email: "other@example.test", name: "Other", password: "other-password" };
    const other = store.createUser(otherAccount);
    const channel = store.createChannel({ name: "Operator channel", ratio: "1", rule: { kind: "all" } });
    store.setUserChannels(operator.id, [channel.id]);
    const key = store.createApiKey("Existing key", operator.id, channel.id);
    const otherKey = store.createApiKey("Other key", other.id);
    store.grantUsd(operator.id, "17.23");
    store.grantUsd(other.id, "8.90");
    const access = (command: "grant" | "revoke", user: { id: string; email: string }) => {
      const { status, stderr } = spawnSync(process.execPath, [
        "--import", "tsx", fileURLToPath(new URL("./admin-access.ts", import.meta.url)), command, user.id, user.email,
      ], { env: { ...process.env, VIATE_DATA_DIR: dataDir }, encoding: "utf8" });
      assert.equal(status, 0, stderr);
    };
    const origin = { host: "localhost", origin: "http://localhost" };
    const login = (email: string, password: string) => app.inject({
      method: "POST", url: "/api/auth/login", headers: origin, payload: { email, password },
    });
    async function signIn(email: string, password: string, canAdmin: boolean) {
      const response = await login(email, password);
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().canAdmin, canAdmin);
      return {
        ...origin,
        cookie: String(response.headers["set-cookie"]).split(";", 1)[0],
        "x-viate-csrf": response.json().csrf as string,
      };
    }
    const recovery = scenario === "password reset between revoke and regrant";
    if (recovery) access("grant", operator);
    access("grant", other);
    const otherHeaders = await signIn(other.email, otherAccount.password, true);
    const old = await signIn(operator.email, account.password, recovery);
    const secondOld = await signIn(operator.email, account.password, recovery);
    const inventory = async (headers: typeof old) => {
      const result = await Promise.all(["usage", "keys", "channels"].map((path) => app.inject({
        url: `/api/portal/${path}`, headers,
      })));
      for (const response of result) assert.equal(response.statusCode, 200);
      const [usage, keys, channels] = result.map((response) => response.json());
      return { userId: usage.user.id, balance: usage.user.balanceUsd, keys: keys.apiKeys, channels: channels.channels };
    };
    const original = await inventory(old);
    assert.equal(original.userId, operator.id);
    assert.equal(original.balance, "17.23");
    assert.deepEqual(original.keys.map(({ id, userId, channelId }: { id: string; userId: string; channelId: string }) =>
      [id, userId, channelId]), [[key.apiKey.id, operator.id, channel.id]]);
    assert.deepEqual(original.channels.map(({ id }: { id: string }) => id), [channel.id]);

    const nextPassword = " new password 🔒 ";
    const update = { method: "PATCH", url: `/api/admin/users/${operator.id}` } as const;
    if (recovery) {
      const reset = { ...update, headers: otherHeaders, payload: { password: nextPassword } };
      assert.equal((await app.inject(reset)).statusCode, 403);
      access("revoke", operator);
      assert.equal((await app.inject({ url: "/api/admin/users", headers: old })).statusCode, 403);
      assert.deepEqual(await inventory(old), original);
      assert.equal((await app.inject(reset)).statusCode, 200);
    } else {
      assert.equal((await app.inject({
        method: "POST", url: "/api/portal/password", headers: old,
        payload: { currentPassword: account.password, newPassword: nextPassword },
      })).statusCode, 200);
    }
    assert.equal((await app.inject({ url: "/api/auth/session", headers: old })).statusCode, 401);
    assert.equal((await login(operator.email, account.password)).statusCode, 401);
    access("grant", operator);

    const write = { ...update, payload: { name: "Updated operator" } };
    for (const headers of [secondOld, old]) {
      for (const url of ["/admin", "/admin/users"]) {
        const page = await app.inject({ url, headers });
        assert.equal(page.statusCode, 302);
        assert.doesNotMatch(page.body, /Viate Console Test Fixture/);
      }
      assert.equal((await app.inject({ url: "/api/admin/users", headers })).statusCode, 401);
      assert.equal((await app.inject({ ...write, headers })).statusCode, 401);
      assert.equal((await app.inject({ url: "/api/portal/keys", headers })).statusCode, 401);
    }
    assert.equal(store.getUser(operator.id)?.name, account.name);

    const current = await signIn(operator.email, nextPassword, true);
    assert.deepEqual(await inventory(current), original);
    assert.equal((await app.inject({ url: "/admin/users", headers: current })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/admin/users", headers: current })).statusCode, 200);
    assert.equal((await app.inject({ ...write, headers: { ...current, "x-viate-csrf": old["x-viate-csrf"] } })).statusCode, 403);
    assert.equal(store.getUser(operator.id)?.name, account.name);
    assert.equal((await app.inject({ ...write, headers: current })).statusCode, 200);
    assert.equal(store.getUser(operator.id)?.name, write.payload.name);
    assert.deepEqual(await inventory(current), original);
    const balanceUrl = "/v1/user/balance";
    assert.equal((await app.inject({ url: balanceUrl, headers: current })).statusCode, 401);
    const ownBalance = await app.inject({ url: balanceUrl, headers: { ...current, authorization: `Bearer ${key.secret}` } });
    const otherBalance = await app.inject({ url: balanceUrl, headers: { ...current, "x-api-key": otherKey.secret } });
    assert.equal(ownBalance.statusCode, 200);
    assert.equal(otherBalance.statusCode, 200);
    assert.equal(ownBalance.json().balanceUsd, "17.23");
    assert.equal(otherBalance.json().balanceUsd, "8.90");
  });
}
