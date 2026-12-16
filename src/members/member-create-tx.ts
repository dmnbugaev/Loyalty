import type { Db } from "../database/database.module.js";
import { enqueueCounterpartySync } from "../imports/moysklad-counterparty-sync.service.js";
import { accounts, members } from "../database/schema.js";
import { nextCardNumber } from "./card-number.js";
import type { CreateMemberDto } from "./dto/member.dto.js";

/** The drizzle transaction type used across creation flows. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface CreatedMemberAccount {
  member: typeof members.$inferSelect;
  account: typeof accounts.$inferSelect;
}

/**
 * The member-creation transaction shared by the admin panel and the cashier
 * registration (ADR 0024): card number drawn inside the tx (unique per
 * tenant — callers retry on the rare draw race), member + account + the
 * MoySklad counterparty push event, all atomic (ADR 0014).
 */
export async function insertMemberTx(
  tx: Tx,
  dto: CreateMemberDto,
  tenantId: string,
  source: string,
): Promise<CreatedMemberAccount> {
  const cardNumber = await nextCardNumber(tx, tenantId);
  const [member] = await tx
    .insert(members)
    .values({
      tenantId,
      phone: dto.phone,
      cardNumber,
      lastName: dto.lastName ?? null,
      firstName: dto.firstName ?? null,
      middleName: dto.middleName ?? null,
      birthDate: dto.birthDate ?? null,
      source,
    })
    .returning();
  const [account] = await tx
    .insert(accounts)
    .values({ memberId: member.id, tenantId })
    .returning();
  // ADR 0014: the member becomes a MoySklad counterparty — the push
  // event commits atomically with the creation itself.
  await enqueueCounterpartySync(tx, member.id, tenantId);
  return { member, account };
}
