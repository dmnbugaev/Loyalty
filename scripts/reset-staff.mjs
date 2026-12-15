#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmod, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hash } from "@node-rs/argon2";
import postgres from "postgres";

const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };
const NETWORKS = [
  { slug: "prohook", name: "ProHook", cashiers: 31 },
  { slug: "bunker", name: "Бункер", cashiers: 18 },
];
const STORE_ASSIGNMENTS = {
  prohook: [
    { name: "Главный", from: 1, to: 11 },
    { name: "Курский", from: 12, to: 21 },
    { name: "Северный", from: 22, to: 31 },
  ],
  bunker: [{ name: "Главный", from: 1, to: 18 }],
};

export function generatePassword() {
  return randomBytes(18).toString("base64url");
}

export function buildStaffPlan(tenants, stores) {
  const plan = [];
  for (const network of NETWORKS) {
    const tenant = tenants.find((row) => row.slug === network.slug);
    if (!tenant) throw new Error(`Tenant not found: ${network.slug}`);
    const office = [
      ["admin", "tenant_admin", "Администратор"],
      ["director", "director", "Директор"],
      ["marketer", "marketer", "Маркетолог"],
      ["smm", "smm", "SMM-специалист"],
    ];
    for (const [loginSuffix, role, title] of office) {
      plan.push({
        tenantId: tenant.id,
        tenantSlug: network.slug,
        login: `${network.slug}.${loginSuffix}`,
        fullName: `${title} ${network.name}`,
        role,
        storeIds: [],
      });
    }
    for (let number = 1; number <= network.cashiers; number += 1) {
      const assignment = STORE_ASSIGNMENTS[network.slug].find(
        (row) => number >= row.from && number <= row.to,
      );
      if (!assignment) throw new Error(`No store assignment for ${network.slug} cashier ${number}`);
      const matching = stores.filter(
        (store) => store.tenantSlug === network.slug && store.name === assignment.name,
      );
      if (matching.length !== 1) {
        throw new Error(`Expected one store ${assignment.name} for ${network.slug}, found ${matching.length}`);
      }
      const suffix = String(number).padStart(2, "0");
      plan.push({
        tenantId: tenant.id,
        tenantSlug: network.slug,
        login: `${network.slug}.cashier${suffix}`,
        fullName: `Кассир ${network.name} ${suffix}`,
        role: "cashier",
        storeIds: [matching[0].id],
      });
    }
  }
  return plan;
}

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function outsideRepo(value, label) {
  if (!value || !path.isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
  const resolved = path.resolve(value);
  if (resolved === process.cwd() || resolved.startsWith(`${process.cwd()}${path.sep}`)) {
    throw new Error(`${label} must be outside the repository`);
  }
  return resolved;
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
  const escape = (value) => `"${String(value).replaceAll('"', '""')}"`;
  return [
    ["login", "fullName", "role", "tenantSlug", "password", "storeIds"],
    ...rows.map((row) => [row.login, row.fullName, row.role, row.tenantSlug, row.password, row.storeIds.join(";")]),
  ]
    .map((row) => row.map(escape).join(","))
    .join("\n") + "\n";
}

async function main() {
  if (!process.argv.includes("--confirm-local-reset")) {
    throw new Error("Refusing reset without --confirm-local-reset");
  }
  const backupPath = outsideRepo(arg("backup-file"), "--backup-file");
  const credentialsPath = outsideRepo(arg("credentials-output"), "--credentials-output");
  const backup = await stat(backupPath).catch(() => null);
  if (!backup?.isFile() || backup.size === 0) throw new Error("Backup file is missing or empty");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const hostname = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname)) {
    throw new Error("Refusing reset on a non-local database host");
  }

  const sql = postgres(url, { max: 1 });
  let credentialsWritten = false;
  try {
    const [target] = await sql`select current_database() as name, current_setting('port') as port`;
    if (target.name !== "loyalty" || target.port !== "5433") {
      throw new Error(`Refusing reset for target ${target.name}:${target.port}`);
    }
    const before = await counts(sql);
    if (before.redemption_requests !== 0) {
      throw new Error("Refusing reset while redemption_requests reference employees");
    }
    const tenants = await sql`select id, slug from tenants where slug in ('prohook', 'bunker')`;
    const stores = await sql`
      select s.id, s.tenant_id as "tenantId", t.slug as "tenantSlug", s.name
      from stores s join tenants t on t.id = s.tenant_id
      where t.slug in ('prohook', 'bunker') and s.status = 'active'
    `;
    const plan = buildStaffPlan(tenants, stores);
    for (const employee of plan) {
      employee.password = generatePassword();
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
        if (employee.storeIds.length) {
          await tx`
            insert into employee_store_access (employee_id, store_id)
            values (${created.id}, ${employee.storeIds[0]})
          `;
        }
      }
      const after = await counts(tx);
      for (const key of ["members", "accounts", "purchases", "ledger_entries", "promotions", "redemption_requests"]) {
        if (after[key] !== before[key]) throw new Error(`Business data count changed: ${key}`);
      }
      const [staff] = await tx`
        select
          (select count(*)::int from employees) as employees,
          (select count(*)::int from employee_store_access) as assignments
      `;
      if (staff.employees !== 57 || staff.assignments !== 49) {
        throw new Error(`Unexpected staff counts: ${staff.employees} employees, ${staff.assignments} assignments`);
      }
    });
    console.log(`Created 57 employees and 49 cashier store assignments. Credentials: ${credentialsPath}`);
  } catch (error) {
    if (credentialsWritten) await unlink(credentialsPath).catch(() => {});
    throw error;
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Staff reset failed");
    process.exitCode = 1;
  });
}
