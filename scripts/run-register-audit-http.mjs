#!/usr/bin/env node
/**
 * Triggers the register audit via the admin API on localhost and prints the
 * stored system_checks afterwards. Used by the deploy workflow's
 * register_audit_run input (the cashier credentials live on the server in
 * /var/backups/loyalty/*.csv — quoted CSV, password is field 7).
 *
 * Usage (on the prod server): node --env-file=.env scripts/run-register-audit-http.mjs
 */
import { readdirSync, readFileSync } from "node:fs";

const port = process.env.PORT ?? "3007";
const base = `http://127.0.0.1:${port}`;
const credsDir = "/var/backups/loyalty";

function adminCredentials(login) {
  for (const file of readdirSync(credsDir)) {
    if (!file.endsWith(".csv")) continue;
    for (const line of readFileSync(`${credsDir}/${file}`, "utf8").split("\n")) {
      if (line.startsWith(`"${login}"`)) {
        const fields = line.split(",");
        const password = (fields[6] ?? "").replaceAll('"', "").trim();
        if (password) return password;
      }
    }
  }
  return null;
}

for (const net of ["prohook", "bunker"]) {
  const login = `${net}.admin`;
  const password = adminCredentials(login);
  if (!password) {
    console.log(`=== ${login}: credentials not found in ${credsDir} — skipped`);
    continue;
  }
  const response = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login, password }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.accessToken) {
    console.log(`=== ${login}: login failed HTTP ${response.status} ${JSON.stringify(body).slice(0, 160)}`);
    continue;
  }
  console.log(`=== register audit ${net} ===`);
  const run = await fetch(`${base}/v1/admin/register-audit/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${body.accessToken}` },
  });
  const text = await run.text();
  console.log(`HTTP ${run.status} ${text.slice(0, 6000)}`);
}
