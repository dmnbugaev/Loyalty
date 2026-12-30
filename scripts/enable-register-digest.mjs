#!/usr/bin/env node
/**
 * Writes the Telegram digest settings into the prod .env (idempotent,
 * keeps a timestamped backup next to it). Used once by the deploy
 * workflow's register_digest_setup input — the bot token comes from the
 * TELEGRAM_REGISTER_AUDIT_BOT_TOKEN GitHub secret, chat ids from the args.
 *
 * Usage: node scripts/enable-register-digest.mjs --token <botToken> --chats <id,id,...> [--off]
 *   --off removes both lines instead (disables the digest).
 */
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const off = process.argv.includes("--off");
const token = arg("token");
const chats = arg("chats");
if (!off && (!token || !chats)) {
  console.error("required: --token <botToken> --chats <id,id,...> (or --off)");
  process.exit(1);
}

const envPath = new URL("../.env", import.meta.url).pathname;
const original = readFileSync(envPath, "utf8");
copyFileSync(envPath, `${envPath}.bak-${Math.floor(Date.now() / 1000)}`);

const wanted = off
  ? []
  : [
      `TELEGRAM_REGISTER_AUDIT_BOT_TOKEN=${token}`,
      `TELEGRAM_REGISTER_AUDIT_CHAT_ID=${chats}`,
    ];

const kept = original
  .split("\n")
  .filter((line) => !line.startsWith("TELEGRAM_REGISTER_AUDIT_BOT_TOKEN=") && !line.startsWith("TELEGRAM_REGISTER_AUDIT_CHAT_ID="));
const base = kept[kept.length - 1] === "" ? kept.slice(0, -1) : kept;
const next = [...base, ...wanted].join("\n") + "\n";
writeFileSync(envPath, next);

console.log(
  off
    ? "digest disabled (lines removed)"
    : `digest enabled for chats ${chats}`,
);
