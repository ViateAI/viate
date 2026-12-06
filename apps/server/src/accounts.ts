import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalEmail, hashPassword } from "./passwords.js";

export function migrateAdminGrants(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_grants (
      user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
  `);
}

export function createUserRow(db: DatabaseSync, input: { email: string; name: string; password: string }): string {
  const email = canonicalEmail(input.email);
  if (!email) throw Object.assign(new Error("invalid email"), { statusCode: 400 });
  const name = normalizeName(input.name);
  const password = normalizePassword(input.password);
  const now = new Date().toISOString();
  const id = randomUUID();
  try {
    db.prepare(
      `INSERT INTO users (id, email, name, password_hash, status, balance_nano, inflight, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 0, 0, ?, ?)`,
    ).run(id, email, name, hashPassword(password), now, now);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      throw Object.assign(new Error("email already exists"), { statusCode: 409 });
    }
    throw error;
  }
  return id;
}

export function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 80) {
    throw Object.assign(new Error("name must be 1..80 characters"), { statusCode: 400 });
  }
  return trimmed;
}

export function normalizePassword(password: string): string {
  if (password.length < 8 || password.length > 200) {
    throw Object.assign(new Error("password must be 8..200 characters"), { statusCode: 400 });
  }
  if (/[\r\n]/.test(password)) {
    throw Object.assign(new Error("password must not contain a line break"), { statusCode: 400 });
  }
  return password;
}
