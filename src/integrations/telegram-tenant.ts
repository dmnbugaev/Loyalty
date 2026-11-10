import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { eq } from "drizzle-orm";
import type { Db } from "../database/database.module.js";
import { tenants } from "../database/schema.js";

export type TenantRow = typeof tenants.$inferSelect;

/** Finds a network by slug or answers 404. */
export async function tenantBySlug(db: Db, slug: string): Promise<TenantRow> {
  const [row] = await db.select().from(tenants).where(eq(tenants.slug, slug)).limit(1);
  if (!row) throw new NotFoundException("Unknown network");
  return row;
}

/** Env bot token for the network's Telegram Mini App bot. */
export function telegramBotToken(slug: string): string {
  const name = `TELEGRAM_BOT_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}`;
  const token = process.env[name];
  if (!token || !token.trim()) {
    throw new ServiceUnavailableException(`Telegram bot is not configured for ${slug}`);
  }
  return token.trim();
}
