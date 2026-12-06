import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelPriceLookup } from "./chat.js";
import type { AdminStore, CreatedApiKey } from "./store.js";

export const testAdminAccount = { email: "operator@example.test", password: "correct-horse" };

export function seedTestAdmin(store: AdminStore) {
  const user = store.createUser({ ...testAdminAccount, name: "Test operator" });
  const db = new DatabaseSync(join(store.dataDir, "viate.sqlite"));
  try {
    db.prepare("INSERT INTO admin_grants (user_id) VALUES (?)").run(user.id);
  } finally {
    db.close();
  }
  return user;
}

export const zeroModelPrices: ModelPriceLookup = {
  ready: true,
  lookup: () => ({ inputNanoPerMillion: 0, outputNanoPerMillion: 0 }),
};

export function issueClient(store: AdminStore, name: string, channelId?: string | null): CreatedApiKey {
  const local = name.toLowerCase().replace(/[^a-z0-9]+/g, "") || "client";
  const user = store.createUser({
    email: `${local}-${randomUUID()}@example.com`,
    name,
    password: "password1",
  });
  store.grantUsd(user.id, "100");
  return store.createApiKey(name, user.id, channelId);
}
