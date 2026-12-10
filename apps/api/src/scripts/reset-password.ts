import { randomInt } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../db/index.js";
import { users } from "../db/schema.js";
import { hashPassword } from "../services/auth.js";

function generateTempPassword(length = 14): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[randomInt(0, alphabet.length)];
  }
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const rawEmail = args[0]?.trim();
  const explicitPassword = args[1];

  if (!rawEmail) {
    console.error("Usage: pnpm user:reset-password <email> [new-password]");
    process.exitCode = 1;
    return;
  }

  const email = rawEmail.toLowerCase();
  const newPassword = explicitPassword ?? generateTempPassword();

  if (newPassword.length < 8 || newPassword.length > 128) {
    console.error("Error: password must be between 8 and 128 characters.");
    process.exitCode = 1;
    return;
  }

  const [target] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!target) {
    console.error(`Error: user with email "${email}" not found.`);
    process.exitCode = 1;
    return;
  }

  if (target.authProvider !== "local") {
    console.error(`Error: user "${email}" uses authProvider="${target.authProvider}", not local.`);
    process.exitCode = 1;
    return;
  }

  const passwordHash = await hashPassword(newPassword);
  await db.update(users).set({ passwordHash }).where(eq(users.id, target.id));

  console.log(`Password updated for ${target.displayName} <${target.email}> (role: ${target.role}).`);
  if (!explicitPassword) {
    console.log(`Generated temporary password: ${newPassword}`);
  }
}

main()
  .catch((err) => {
    console.error("Failed to reset password:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
