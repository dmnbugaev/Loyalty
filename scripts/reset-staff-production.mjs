#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmod, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const APP_DIR = process.env.LOYALTY_APP_DIR ?? "/var/www/Loyalty";
const { hash } = await import(pathToFileURL(path.join(APP_DIR, "node_modules/@node-rs/argon2/index.js")).href);
const { default: postgres } = await import(pathToFileURL(path.join(APP_DIR, "node_modules/postgres/src/index.js")).href);

const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };
const NETWORKS = [
  { slug: "prohook", name: "ProHook", cashiers: 31 },
  { slug: "bunker", name: "Бункер", cashiers: 18 },
];
const EXCLUDED_STORE = /^брак|^даня|^илья|^прохук|^бункер|^рц|^ремонт|^ожидает|^шаблон|^доставка|^самовывоз|^склад\s+(доставка|анастасия|елена|юлия|виктора|техническая)\b/i;

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function buildPlan(tenants, stores) {
  const plan = [];
  for (const network of NETWORKS) {
    const tenant = tenants.find((row) => row.slug === network.slug);
    if (!tenant) throw new Error(`Tenant not found: ${network.slug}`);
    for (const [suffix, role, title] of [
      ["admin", "tenant_admin", "Администратор"],
      ["director", "director", "Директор"],
      ["marketer", "marketer", "Маркетолог"],
      ["smm", "smm", "SMM-специалист"],
    ]) {
      plan.push({ tenantId: tenant.id, tenantSlug: network.slug, login: `${network.slug}.${suffix}`, fullName: `${title} ${network.name}`, role, store: null });
    }
    const retail = stores
      .filter((store) => store.tenantSlug === network.slug && !EXCLUDED_STORE.test(store.name))
      .sort((a, b) => a.name.localeCompare(b.name, "ru"));
    if (retail.length < network.cashiers) {
      throw new Error(`Only ${retail.length} retail stores for ${network.cashiers} ${network.slug} cashiers`);
    }
    for (let number = 1; number <= network.cashiers; number += 1) {
      const suffix = String(number).padStart(2, "0");
      plan.push({
        tenantId: tenant.id,
        tenantSlug: network.slug,
        login: `${network.slug}.cashier${suffix}`,
        fullName: `Кассир ${network.name} ${suffix}`,
        role: "cashier",
        store: retail[number - 1],
      });
    }
  }
  return plan;
}

async function counts(sql) {
  const [row] = await sql`
    select
      (select count(*)::int from members) as members,
      (select count(*)::int from accounts) as accounts,
      (select count(*)::int from purchases) as purchases,
      (select count(*)::int from ledger_entries) as ledger_entries,
      (select count(*)::int from promotions) as promotions,
      (select count(*)::int from redemption_requests) as redemption_requests
  `;
  return row;
}

function csv(rows) {
  const escape = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  return [
    ["login", "fullName", "role", "tenantSlug", "storeName", "storeId", "password"],
    ...rows.map((row) => [row.login, row.fullName, row.role, row.tenantSlug, row.store?.name, row.store?.id, row.password]),
  ].map((row) => row.map(escape).join(",")).join("\n") + "\n";
}

async function main() {
  if (!process.argv.includes("--confirm-production-reset")) {
    throw new Error("Refusing production reset without --confirm-production-reset");
  }
  const backupPath = arg("backup-file");
  const credentialsPath = arg("credentials-output");
  if (!backupPath || !credentialsPath || !path.isAbsolute(backupPath) || !path.isAbsolute(credentialsPath)) {
    throw new Error("Absolute --backup-file and --credentials-output are required");
  }
  if (credentialsPath.startsWith("/var/www/Loyalty/")) {
    throw new Error("Credentials must be outside the application directory");
  }
  const backup = await stat(backupPath).catch(() => null);
  if (!backup?.isFile() || backup.size === 0) throw new Error("Backup is missing or empty");
  if (Date.now() - backup.mtimeMs > 6 * 60 * 60 * 1000) throw new Error("Backup is older than 6 hours");

  const sql = postgres(process.env.DATABASE_URL, { max: 1 });
  let credentialsWritten = false;
  try {
    const [target] = await sql`select current_database() as name, current_setting(${"port"}) as port`;
    if (target.name !== "loyalty" || target.port !== "5432") {
      throw new Error(`Unexpected production target ${target.name}:${target.port}`);
    }
    const before = await counts(sql);
    if (before.redemption_requests !== 0) throw new Error("Redemption requests reference employees");
    const tenants = await sql`select id, slug from tenants where slug in ('prohook', 'bunker')`;
    const stores = await sql`
      select s.id, t.slug as "tenantSlug", s.name
      from stores s join tenants t on t.id = s.tenant_id
      where t.slug in ('prohook', 'bunker') and s.status = 'active'
    `;
    const plan = buildPlan(tenants, stores);
    for (const employee of plan) {
      employee.password = randomBytes(18).toString("base64url");
      employee.passwordHash = await hash(employee.password, ARGON2_OPTIONS);
    }
    await writeFile(credentialsPath, csv(plan), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(credentialsPath, 0o600);
    credentialsWritten = true;

    await sql.begin(async (tx) => {
      await tx`delete from employees`;
      for (const employee of plan) {
        const [created] = await tx`
          insert into employees (tenant_id, login, password_hash, full_name, role)
          values (${employee.tenantId}, ${employee.login}, ${employee.passwordHash}, ${employee.fullName}, ${employee.role})
          returning id
        `;
        if (employee.store) {
          await tx`
            insert into employee_store_access (employee_id, store_id)
            values (${created.id}, ${employee.store.id})
          `;
        }
      }
      const after = await counts(tx);
      for (const key of ["members", "accounts", "purchases", "ledger_entries", "promotions", "redemption_requests"]) {
        if (after[key] !== before[key]) throw new Error(`Business data changed: ${key}`);
      }
      const [staff] = await tx`
        select
          (select count(*)::int from employees) as employees,
          (select count(*)::int from employee_store_access) as assignments
      `;
      if (staff.employees !== 57 || staff.assignments !== 49) {
        throw new Error(`Unexpected staff counts ${staff.employees}/${staff.assignments}`);
      }
    });
    console.log(`Production staff reset complete: 57 employees, 49 store assignments. Credentials: ${credentialsPath}`);
  } catch (error) {
    if (credentialsWritten) await unlink(credentialsPath).catch(() => {});
    throw error;
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Production staff reset failed");
  process.exitCode = 1;
});
