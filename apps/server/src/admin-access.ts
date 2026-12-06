import { accessSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createUserRow } from "./accounts.js";
import { canonicalEmail } from "./passwords.js";

const usage = `Usage (set VIATE_DATA_DIR to the initialized server data directory):
  node dist/admin-access.js list
  node dist/admin-access.js grant <user-id> <email>
  node dist/admin-access.js revoke <user-id> <email>
  node dist/admin-access.js create-user <email> <name>   # reads password from stdin, no trailing newline`;

try {
  const [command, first, second, ...extra] = process.argv.slice(2);
  if (command === "--help" && !first) {
    console.log(usage);
  } else {
    if (!(command === "list" && first === undefined) && !(
      (command === "grant" || command === "revoke" || command === "create-user") && first && second && extra.length === 0
    )) throw new Error(usage);

    const dataDir = process.env.VIATE_DATA_DIR;
    if (!dataDir?.trim()) throw new Error("VIATE_DATA_DIR must explicitly name the initialized server data directory");
    const path = join(dataDir, "viate.sqlite");
    accessSync(path); // Do not create a database if the deployment directory is wrong.
    const db = new DatabaseSync(path, { readOnly: command === "list", timeout: 5000 });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'admin_grants'").get()) {
        throw new Error("start the upgraded Viate server against this database first");
      }
      if (command === "list") {
        const users = db.prepare(`
          SELECT users.id, users.email, users.status, admin_grants.user_id IS NOT NULL AS admin
          FROM users LEFT JOIN admin_grants ON users.id = admin_grants.user_id ORDER BY users.email
        `).all();
        console.log(JSON.stringify(users.map(({ admin, ...user }) => ({ ...user, admin: admin === 1 })), null, 2));
      } else if (command === "create-user") {
        if (process.stdin.isTTY) throw new Error("supply the password on stdin without a trailing newline; see README.md");
        const id = createUserRow(db, { email: first!, name: second!, password: readFileSync(0, "utf8") });
        console.log(`Created customer ${id} with no administrator grant.`);
      } else {
        changeGrant(db, command, first!, second!);
      }
    } finally {
      db.close();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "administrator operation failed");
  process.exitCode = 1;
}

function changeGrant(db: DatabaseSync, command: "grant" | "revoke", id: string, expectedEmail: string): void {
  const email = canonicalEmail(expectedEmail);
  db.exec("BEGIN IMMEDIATE");
  try {
    const user = email && db.prepare("SELECT status FROM users WHERE id = ? AND email = ?").get(id, email);
    if (!user) throw new Error("user ID and email do not match an existing account; run list and verify the target");
    if (command === "grant") {
      if (user.status !== "active") throw new Error("cannot grant administrator access to a disabled account");
      db.prepare("INSERT INTO admin_grants (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING").run(id);
    } else {
      db.prepare("DELETE FROM admin_grants WHERE user_id = ?").run(id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  console.log(command === "grant" ? `Administrator access granted for ${id}.` : `No administrator grant remains for ${id}.`);
}
