import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { stores } from "../database/schema.js";
import type { CreateStoreDto, UpdateStoreDto } from "./dto/store.dto.js";

export type StoreRow = typeof stores.$inferSelect;

@Injectable()
export class StoresService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async create(dto: CreateStoreDto, tenantId: string): Promise<StoreRow> {
    try {
      const [row] = await this.db
        .insert(stores)
        .values({
          tenantId,
          externalId: dto.externalId ?? null,
          name: dto.name,
          address: dto.address,
          city: dto.city,
        })
        .returning();
      return row;
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as { code?: string }).code === "23505") {
        throw new ConflictException("External id already used in this network");
      }
      throw error;
    }
  }

  async findById(id: string): Promise<StoreRow> {
    const [row] = await this.db.select().from(stores).where(eq(stores.id, id)).limit(1);
    if (!row) throw new NotFoundException("Store not found");
    return row;
  }

  /** tenantId null = all tenants (super admin only). */
  async list(tenantId: string | null, options?: { includeClosed?: boolean }): Promise<StoreRow[]> {
    const conditions = [
      ...(tenantId ? [eq(stores.tenantId, tenantId)] : []),
      ...(options?.includeClosed ? [] : [eq(stores.status, "active")]),
    ];
    const query = this.db.select().from(stores);
    if (conditions.length > 0) {
      return query.where(and(...conditions));
    }
    return query;
  }

  async update(id: string, dto: UpdateStoreDto): Promise<StoreRow> {
    await this.findById(id);
    const [row] = await this.db
      .update(stores)
      .set({
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.address !== undefined ? { address: dto.address } : {}),
        ...(dto.city !== undefined ? { city: dto.city } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.externalId !== undefined ? { externalId: dto.externalId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(stores.id, id))
      .returning();
    return row;
  }
}
