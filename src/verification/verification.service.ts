import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  decrypt,
  encrypt,
  generateNumericCode,
  hmacHex,
  parseKey,
  safeEqualHex,
} from "../common/crypto.js";
import { DB, type Db } from "../database/database.module.js";
import {
  accounts,
  memberIdentities,
  members,
  outboxEvents,
  redemptionRequests,
  tenants,
  verificationAttempts,
  verificationChallenges,
} from "../database/schema.js";
import { LedgerService, type RedemptionInput, type RedemptionRequestRow } from "../ledger/ledger.service.js";
import { OutboxService } from "../outbox/outbox.service.js";
import { VERIFICATION_SENDERS, type SenderRegistry } from "./senders.js";

const CODE_TTL_SECONDS = 180;
const CODE_LENGTH = 6;
/** Initial code + 3 resends per redemption request. */
const MAX_CHALLENGES_PER_REQUEST = 4;
const RESEND_COOLDOWN_SECONDS = 30;

export type IdentityRow = typeof memberIdentities.$inferSelect;

export interface RedemptionStartResult {
  request: RedemptionRequestRow;
  channel: IdentityRow["provider"];
}

@Injectable()
export class VerificationService implements OnModuleInit {
  private readonly logger = new Logger(VerificationService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
    private readonly outbox: OutboxService,
    @Inject(VERIFICATION_SENDERS) private readonly senders: SenderRegistry,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    this.outbox.registerHandler("otp.send", (payload) =>
      this.deliverOtp(payload as { challengeId: string }),
    );
  }

  /* ---------------------------------------------------------------- */
  /* Start / resend                                                    */
  /* ---------------------------------------------------------------- */

  /** Creates the redemption request and the first code in one transaction. */
  async startRedemption(
    input: RedemptionInput,
  ): Promise<RedemptionStartResult> {
    const result = await this.db.transaction(async (tx) => {
      const identity = await this.identityForAccount(tx, input.accountId);
      if (!identity) {
        throw new UnprocessableEntityException(
          "У участника нет привязанного мессенджера для подтверждения списаний",
        );
      }
      const request = await this.ledger.createRedemptionTx(tx, input);
      const challenge = await this.createChallengeTx(tx, request, identity);
      await tx.insert(outboxEvents).values({
        eventType: "otp.send",
        payload: { challengeId: challenge.id } as Record<string, unknown>,
      });
      return { request, channel: identity.provider as RedemptionStartResult["channel"] };
    });
    void this.outbox.kick();
    return result;
  }

  async resend(requestId: string): Promise<{ channel: string; expiresAt: Date }> {
    const result = await this.db.transaction(async (tx) => {
      const request = await this.lockPendingRequest(tx, requestId);
      const identity = await this.identityForAccount(tx, request.accountId);
      if (!identity) {
        throw new ServiceUnavailableException("Identity disappeared");
      }

      const existing = await tx
        .select({ createdAt: verificationChallenges.createdAt })
        .from(verificationChallenges)
        .where(eq(verificationChallenges.redemptionRequestId, requestId))
        .orderBy(desc(verificationChallenges.createdAt));
      if (existing.length >= MAX_CHALLENGES_PER_REQUEST) {
        throw new ConflictException("Слишком много кодов для этой заявки, начните новую");
      }
      const cooldownMs = Date.now() - existing[0].createdAt.getTime();
      if (cooldownMs < RESEND_COOLDOWN_SECONDS * 1000) {
        throw new ConflictException(
          `Подождите ${Math.ceil((RESEND_COOLDOWN_SECONDS * 1000 - cooldownMs) / 1000)} с перед повторной отправкой`,
        );
      }

      const challenge = await this.createChallengeTx(tx, request, identity);
      await tx.insert(outboxEvents).values({
        eventType: "otp.send",
        payload: { challengeId: challenge.id } as Record<string, unknown>,
      });
      return { channel: identity.provider, expiresAt: challenge.expiresAt };
    });
    void this.outbox.kick();
    return result;
  }

  /* ---------------------------------------------------------------- */
  /* Confirm                                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Single transaction: lock request and challenge, verify the code, consume
   * the challenge and complete the ledger redemption. A wrong-code attempt
   * counter MUST commit (throwing inside the tx would roll it back), so the
   * callback returns a discriminated result instead of throwing.
   */
  async confirm(
    requestId: string,
    code: string,
    meta: { ip?: string },
  ): Promise<{ status: "confirmed"; balanceAfter: number }> {
    const outcome = await this.db.transaction<
      { ok: true; balanceAfter: number } | { ok: false; message: string }
    >(async (tx) => {
      const request = await this.lockPendingRequest(tx, requestId);

      const [challenge] = await tx
        .select()
        .from(verificationChallenges)
        .where(
          and(
            eq(verificationChallenges.redemptionRequestId, requestId),
            isNull(verificationChallenges.consumedAt),
          ),
        )
        .limit(1)
        .for("update");
      if (!challenge) {
        throw new ConflictException("Нет активного кода, запросите повторную отправку");
      }
      if (challenge.expiresAt.getTime() <= Date.now()) {
        throw new ConflictException("Код истёк, запросите повторную отправку");
      }
      if (challenge.attemptsUsed >= challenge.maxAttempts) {
        throw new ConflictException(
          "Попытки ввода исчерпаны, запросите повторную отправку кода",
        );
      }

      const key = parseKey(this.config.getOrThrow<string>("otp.hmacSecret"), "OTP_HMAC_SECRET");
      if (!safeEqualHex(hmacHex(code, key), challenge.codeHash)) {
        const attemptsUsed = challenge.attemptsUsed + 1;
        await tx
          .update(verificationChallenges)
          .set({ attemptsUsed })
          .where(eq(verificationChallenges.id, challenge.id));
        await tx.insert(verificationAttempts).values({
          challengeId: challenge.id,
          outcome: "wrong_code",
          ip: meta.ip,
        });
        const left = challenge.maxAttempts - attemptsUsed;
        return {
          ok: false as const,
          message:
            left > 0 ? `Неверный код, осталось попыток: ${left}` : "Попытки ввода исчерпаны",
        };
      }

      await tx
        .update(verificationChallenges)
        .set({ consumedAt: new Date(), codeEncrypted: null })
        .where(eq(verificationChallenges.id, challenge.id));
      await tx
        .insert(verificationAttempts)
        .values({ challengeId: challenge.id, outcome: "ok", ip: meta.ip });

      await this.ledger.completeRedemptionTx(tx, requestId);

      const [account] = await tx
        .select({ balancePoints: accounts.balancePoints })
        .from(accounts)
        .where(eq(accounts.id, request.accountId))
        .limit(1);
      return { ok: true as const, balanceAfter: account?.balancePoints ?? 0 };
    });

    if (!outcome.ok) {
      throw new ConflictException(outcome.message);
    }
    return { status: "confirmed", balanceAfter: outcome.balanceAfter };
  }

  /* ---------------------------------------------------------------- */
  /* Outbox delivery                                                   */
  /* ---------------------------------------------------------------- */

  private async deliverOtp(payload: { challengeId: string }): Promise<void> {
    const [row] = await this.db
      .select({
        challenge: verificationChallenges,
        request: redemptionRequests,
        tenantSlug: tenants.slug,
        tenantName: tenants.name,
        providerUserId: memberIdentities.providerUserId,
      })
      .from(verificationChallenges)
      .innerJoin(
        redemptionRequests,
        eq(redemptionRequests.id, verificationChallenges.redemptionRequestId),
      )
      .innerJoin(tenants, eq(tenants.id, redemptionRequests.tenantId))
      .innerJoin(
        memberIdentities,
        eq(memberIdentities.id, verificationChallenges.memberIdentityId),
      )
      .where(eq(verificationChallenges.id, payload.challengeId))
      .limit(1);
    if (!row) return;
    const { challenge } = row;
    if (challenge.consumedAt || !challenge.codeEncrypted) return;
    const ttlLeft = Math.max(
      0,
      Math.round((challenge.expiresAt.getTime() - Date.now()) / 1000),
    );
    if (ttlLeft <= 0) return;

    const key = parseKey(this.config.getOrThrow<string>("otp.encryptionKey"), "OTP_ENCRYPTION_KEY");
    const code = decrypt(challenge.codeEncrypted, key);
    const sender = this.senders[challenge.channel as "telegram" | "max" | "voice"];
    if (!sender) {
      throw new ServiceUnavailableException(`No sender for channel ${challenge.channel}`);
    }
    try {
      await sender.send({
        tenantSlug: row.tenantSlug,
        tenantName: row.tenantName,
        channel: challenge.channel as "telegram" | "max" | "voice",
        providerUserId: row.providerUserId,
        code,
        ttlSeconds: ttlLeft,
        context: { kind: "redemption", pointsRequested: row.request.pointsRequested },
      });
    } catch (error) {
      // Surface the failure on the challenge (visible to the cashier via
      // GET /ops/redemptions/:id) and rethrow so the outbox retries.
      const message = error instanceof Error ? error.message : "unknown";
      await this.db
        .update(verificationChallenges)
        .set({ deliveryError: message.slice(0, 300) })
        .where(eq(verificationChallenges.id, challenge.id));
      throw error;
    }
    await this.db
      .update(verificationChallenges)
      .set({ deliveredAt: new Date(), deliveryError: null })
      .where(eq(verificationChallenges.id, challenge.id));
    this.logger.debug(`otp delivered: challenge ${challenge.id}`);
  }

  /**
   * Delivery state of the latest code of a redemption request, for the
   * cashier UI. "failed" means the last delivery attempt errored — the
   * outbox may still be retrying; check lastError for the reason.
   */
  async statusForRequest(
    redemptionRequestId: string,
  ): Promise<{
    channel: string;
    status: "pending" | "sent" | "failed";
    sentAt: Date | null;
    lastError: string | null;
  } | null> {
    const [row] = await this.db
      .select({
        channel: verificationChallenges.channel,
        deliveredAt: verificationChallenges.deliveredAt,
        deliveryError: verificationChallenges.deliveryError,
      })
      .from(verificationChallenges)
      .where(eq(verificationChallenges.redemptionRequestId, redemptionRequestId))
      .orderBy(desc(verificationChallenges.createdAt))
      .limit(1);
    if (!row) return null;
    return {
      channel: row.channel,
      status: row.deliveredAt ? "sent" : row.deliveryError ? "failed" : "pending",
      sentAt: row.deliveredAt,
      lastError: row.deliveryError,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private async createChallengeTx(
    tx: Db,
    request: RedemptionRequestRow,
    identity: IdentityRow,
  ) {
    // Deactivate previous active codes of this request (one active at a time).
    await tx
      .update(verificationChallenges)
      .set({ consumedAt: new Date(), codeEncrypted: null })
      .where(
        and(
          eq(verificationChallenges.redemptionRequestId, request.id),
          isNull(verificationChallenges.consumedAt),
        ),
      );

    const code = generateNumericCode(CODE_LENGTH);
    const hmacKey = parseKey(this.config.getOrThrow<string>("otp.hmacSecret"), "OTP_HMAC_SECRET");
    const encKey = parseKey(this.config.getOrThrow<string>("otp.encryptionKey"), "OTP_ENCRYPTION_KEY");

    const [challenge] = await tx
      .insert(verificationChallenges)
      .values({
        redemptionRequestId: request.id,
        channel: identity.provider,
        memberIdentityId: identity.id,
        codeHash: hmacHex(code, hmacKey),
        codeEncrypted: encrypt(code, encKey),
        maxAttempts: 5,
        expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000),
      })
      .returning();
    return challenge;
  }

  /** Active identity for the account owner; telegram preferred. */
  private async identityForAccount(tx: Db, accountId: string): Promise<IdentityRow | null> {
    const [row] = await tx
      .select({ identity: memberIdentities })
      .from(memberIdentities)
      .innerJoin(members, eq(members.id, memberIdentities.memberId))
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(eq(accounts.id, accountId))
      .orderBy(sql`case when ${memberIdentities.provider} = 'telegram' then 0 else 1 end`)
      .limit(1);
    return row?.identity ?? null;
  }

  private async lockPendingRequest(tx: Db, requestId: string): Promise<RedemptionRequestRow> {
    const [request] = await tx
      .select()
      .from(redemptionRequests)
      .where(eq(redemptionRequests.id, requestId))
      .limit(1)
      .for("update");
    if (!request) throw new NotFoundException("Redemption request not found");
    if (request.status !== "pending_verification") {
      throw new ConflictException(`Заявка уже ${request.status}`);
    }
    if (request.expiresAt.getTime() <= Date.now()) {
      // The sweeper closes it durably; here we only fail the call.
      throw new ConflictException("Заявка истекла");
    }
    return request;
  }
}
