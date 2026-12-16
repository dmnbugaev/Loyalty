import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { TierProgressService } from "../ledger/tier-progress.service.js";
import {
  accounts,
  ledgerEntries,
  memberIdentities,
  members,
  redemptionRequests,
  stores,
} from "../database/schema.js";

export interface ClientLoyaltySnapshot {
  status: "bound";
  member: {
    id: string;
    /** Null for anonymized members (ADR 0025). */
    phone: string | null;
    firstName: string | null;
    lastName: string | null;
    middleName: string | null;
    birthDate: string | null;
    status: string;
  };
  account: {
    balancePoints: number;
    status: string;
  };
  /** Client-facing progress: percents and dates only, never amounts (ADR 0006). */
  progress: ReturnType<typeof TierProgressService.forClient>;
  history: {
    id: string;
    entryType: string;
    points: number;
    balanceAfter: number;
    createdAt: Date;
    reason: string | null;
  }[];
  pendingRedemption: {
    id: string;
    pointsRequested: number;
    expiresAt: Date;
    storeName: string | null;
  } | null;
}

/**
 * Client-facing loyalty data shared by the Mini App and bot integrations.
 * initData and the service token are handled by the controllers; this service
 * only answers "what does this Telegram account see in this network".
 * Customer responses never contain tier thresholds or spend targets —
 * percents and dates only (ADR 0006).
 */
@Injectable()
export class ClientLoyaltyService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tierProgress: TierProgressService,
  ) {}

  /** null when this Telegram account is not bound to any member of the network. */
  async snapshot(
    tenantId: string,
    providerUserId: string,
    historyLimit = 20,
  ): Promise<ClientLoyaltySnapshot | null> {
    const [bound] = await this.db
      .select({ member: members, account: accounts })
      .from(memberIdentities)
      .innerJoin(members, eq(members.id, memberIdentities.memberId))
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(
        and(
          eq(memberIdentities.provider, "telegram"),
          eq(memberIdentities.providerUserId, providerUserId),
          eq(members.tenantId, tenantId),
        ),
      )
      .limit(1);
    if (!bound) return null;

    const [entryRows, pending, progress] = await Promise.all([
      this.db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.accountId, bound.account.id))
        .orderBy(desc(ledgerEntries.createdAt))
        .limit(Math.min(100, Math.max(1, historyLimit))),
      this.db
        .select({
          id: redemptionRequests.id,
          pointsRequested: redemptionRequests.pointsRequested,
          expiresAt: redemptionRequests.expiresAt,
          storeName: stores.name,
        })
        .from(redemptionRequests)
        .innerJoin(stores, eq(stores.id, redemptionRequests.storeId))
        .where(
          and(
            eq(redemptionRequests.accountId, bound.account.id),
            eq(redemptionRequests.status, "pending_verification"),
          ),
        )
        .orderBy(desc(redemptionRequests.createdAt))
        .limit(1),
      this.tierProgress.forAccount(tenantId, bound.member.id, bound.account.id),
    ]);

    return {
      status: "bound",
      member: {
        id: bound.member.id,
        phone: bound.member.phone,
        firstName: bound.member.firstName,
        lastName: bound.member.lastName,
        middleName: bound.member.middleName,
        birthDate: bound.member.birthDate,
        status: bound.member.status,
      },
      account: {
        balancePoints: bound.account.balancePoints,
        status: bound.account.status,
      },
      progress: TierProgressService.forClient(progress),
      history: entryRows.map((entry) => ({
        id: entry.id,
        entryType: entry.entryType,
        points: entry.points,
        balanceAfter: entry.balanceAfter,
        createdAt: entry.createdAt,
        reason: entry.reason,
      })),
      pendingRedemption: pending[0] ?? null,
    };
  }
}
