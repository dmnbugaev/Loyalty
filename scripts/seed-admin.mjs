#!/usr/bin/env node
/**
 * Creates (or reports) the platform super admin.
 * Usage: npm run seed:admin -- --login admin --password '...' [--fullName 'Name']
 * Reads DATABASE_URL from the environment (.env is loaded by dotenv-style
 * shell, so pass it explicitly or source .env first).
 */
import postgres from "postgres";
import { hash } from "@node-rs/argon2";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const login = arg("login")?.trim().toLowerCase();
const password = arg("password");
const fullName = arg("fullName") ?? "Super Admin";

if (!login || !password) {
  console.error("Usage: seed:admin -- --login <login> --password <password>");
  process.exit(1);
}
if (password.length < 8) {
  console.error("Password must be at least 8 characters");
  process.exit(1);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const sql = postgres(url, { max: 1 });
try {
  const existing = await sql`select id from employees where login = ${login}`;
  if (existing.length > 0) {
    console.log(`Employee ${login} already exists: ${existing[0].id}`);
  } else {
    const passwordHash = await hash(password, {
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const [row] = await sql`
      insert into employees (tenant_id, login, password_hash, full_name, role)
      values (null, ${login}, ${passwordHash}, ${fullName}, 'super_admin')
      returning id
    `;
    console.log(`Super admin ${login} created: ${row.id}`);
  }
} finally {
  await sql.end();
}
