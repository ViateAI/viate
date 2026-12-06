import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildApp, type App } from "./app.js";
import { AdminStore } from "./store.js";
import { seedTestAdmin, testAdminAccount } from "./test-support.js";

describe("GET /admin", () => {
  let dir = "";
  let app: App;
  let store: AdminStore;
  const customer = { email: "customer@example.test", password: "customer-pass", name: "Customer" };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "viate-ui-"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>Viate Admin</title><div id=\"root\"></div>\n");
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "app.js"), "console.log('ok');\n");
    store = await AdminStore.open(join(dir, "state"));
    store.createUser(customer);
    seedTestAdmin(store);
    const empty = async () => [];
    app = await buildApp({
      logger: false,
      adminUiDist: dir,
      store,
      pluginManager: { list: empty, add: empty, update: empty, remove: empty },
    });
  });

  after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("serves public login and assets but not the admin shell to anonymous requests", async () => {
    for (const url of ["/admin", "/admin/", "/admin/oauth-clients", "/admin/index.html"]) {
      const page = await app.inject({ method: "GET", url });
      assert.equal(page.statusCode, 302, url);
      assert.equal(page.headers.location, `/login?next=${encodeURIComponent(url)}`);
      assert.doesNotMatch(page.body, /Viate Admin/);
    }

    const login = await app.inject({ method: "GET", url: "/login" });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers["content-type"]), /text\/html/);

    const asset = await app.inject({ method: "GET", url: "/admin/assets/app.js" });
    assert.equal(asset.statusCode, 200);
    assert.match(asset.body, /console\.log/);
  });

  it("lets the granted customer reach both consoles, without granting other customers access", async () => {
    const signIn = async (account: { email: string; password: string }) => {
      const { email, password } = account;
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: "localhost", origin: "http://localhost" },
        payload: { email, password, role: "admin" },
      });
      assert.equal(response.statusCode, 200);
      return String(response.headers["set-cookie"]).split(";", 1)[0];
    };
    const userCookie = await signIn(customer);
    const adminCookie = await signIn(testAdminAccount);
    for (const url of ["/admin", "/admin/oauth-clients"]) {
      const denied = await app.inject({ url, headers: { cookie: userCookie } });
      assert.equal(denied.statusCode, 302);
      assert.equal(denied.headers.location, `/login?next=${encodeURIComponent(url)}`);
      const page = await app.inject({ url, headers: { cookie: adminCookie } });
      assert.equal(page.statusCode, 200);
      assert.equal(page.headers["cache-control"], "no-store");
    }
    const denied = await app.inject({ url: "/api/admin/users", headers: { cookie: userCookie } });
    assert.equal(denied.statusCode, 403);
    const users = await app.inject({ url: "/api/admin/users", headers: { cookie: adminCookie } });
    assert.deepEqual(users.json().users.map((user: { email: string }) => user.email).sort(), [customer.email, testAdminAccount.email]);
    const keys = await app.inject({ url: "/api/portal/keys", headers: { cookie: adminCookie } });
    assert.equal(keys.statusCode, 200);
  });

  it("redirects / to the portal shell and does not read portal paths from disk", async () => {
    const root = await app.inject({ method: "GET", url: "/" });
    assert.equal(root.statusCode, 302);
    assert.equal(root.headers.location, "/portal");

    const query = await app.inject({ method: "GET", url: "/?x=1" });
    assert.equal(query.statusCode, 302);
    assert.equal(query.headers.location, "/portal?x=1");

    const head = await app.inject({ method: "HEAD", url: "/" });
    assert.equal(head.statusCode, 302);
    assert.equal(head.headers.location, "/portal");

    const portal = await app.inject({ method: "GET", url: "/portal" });
    assert.equal(portal.statusCode, 200);
    assert.match(String(portal.headers["content-type"]), /text\/html/);
    assert.match(portal.body, /Viate Admin/);

    const nested = await app.inject({ method: "GET", url: "/portal/keys" });
    assert.equal(nested.statusCode, 200);
    assert.match(String(nested.headers["content-type"]), /text\/html/);
    assert.match(nested.body, /Viate Admin/);
  });
});
