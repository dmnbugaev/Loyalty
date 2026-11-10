import {
  Controller,
  Get,
  Inject,
  ServiceUnavailableException,
} from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Public } from "../auth/decorators/public.decorator.js";
import { DB, type Db } from "../database/database.module.js";

@Controller("health")
export class HealthController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Public()

  /** Liveness + database readiness for MonitorBot and the reverse proxy. */
  @Get()
  async check(): Promise<{ status: "ok"; db: "up" }> {
    try {
      await this.db.execute(sql`select 1`);
    } catch {
      throw new ServiceUnavailableException({ status: "error", db: "down" });
    }
    return { status: "ok", db: "up" };
  }
}
