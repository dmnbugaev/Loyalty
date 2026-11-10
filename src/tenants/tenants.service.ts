import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { tenants } from "../database/schema.js";
import type { CreateTenantDto, UpdateTenantDto } from "./dto/tenant.dto.js";

export type TenantRow = typeof tenants.$inferSelect;

export interface TenantDto {
  id: string;
  slug: string;
  name: string;
  status: string;
  settings: Record<string, unknown>;
  createdAt: Date;
}

@Injectable()
export class TenantsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async create(dto: CreateTenantDto): Promise<TenantDto> {
    try {
      const [row] = await this.db
        .insert(tenants)
        .values({ slug: dto.slug, name: dto.name })
        .returning();
      return toDto(row);
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as { code?: string }).code === "23505") {
        throw new ConflictException("Slug already exists");
      }
      throw error;
    }
  }

  async findById(id: string): Promise<TenantRow> {
    const [row] = await this.db.select().from(tenants).where(eq(tenants.id, id)).limit(1);
    if (!row) throw new NotFoundException("Tenant not found");
    return row;
  }

  /** All tenants, optionally filtered by slug/status by the caller. */
  async list(): Promise<TenantRow[]> {
    return this.db.select().from(tenants);
  }

  async update(id: string, dto: UpdateTenantDto): Promise<TenantDto> {
    await this.findById(id);
    const [row] = await this.db
      .update(tenants)
      .set({
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.settings !== undefined
          ? { settings: dto.settings as Record<string, unknown> }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, id))
      .returning();
    return toDto(row);
  }
}

function toDto(row: TenantRow): TenantDto {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    settings: (row.settings ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt,
  };
}
