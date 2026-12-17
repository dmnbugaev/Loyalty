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
  memberRegistrations,
  memberIdentities,
  members,
  outboxEvents,
  redemptionRequests,
  tenants,
  verificationAttempts,
  verificationChallenges,
} from "../database/schema.js";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { LedgerService, type RedemptionInput, type RedemptionRequestRow } from "../ledger/ledger.service.js";
import { OutboxService } from "../outbox/outbox.service.js";
import { VERIFICATION_SENDERS, type Channel, type SenderRegistry } from "./senders.js";

const CODE_TTL_SECONDS = 180;
const CODE_LENGTH = 6;
/** Initial code + 3 resends per redemption request. */
const MAX_CHALLENGES_PER_REQUEST = 4;
const RESEND_COOLDOWN_SECONDS = 30;
/** Voice calls are paid: per-phone hourly cap for the delivery worker. */
const VOICE_CALL_WINDOW_MS = 60 * 60 * 1000;

export type IdentityRow = typeof memberIdentities.$inferSelect;

/**
 * Where an OTP for the account owner goes (ADR 0024 cascade): a bound
 * messenger identity when there is one (telegram preferred), otherwise a
 * voice call to the member phone. Phone is kept on the target either way —
 * the resend fallback switches a failing messenger delivery to it.
 */
export interface OtpTarget {
  channel: Channel;
  identityId: string | null;
  phone: string | null;
}

export interface RedemptionStartResult {
  request: RedemptionRequestRow;
  /** "none" when the temporary OTP bypass confirmed the request at creation. */
  channel: Channel | "none";
}

@Injectable()
export class VerificationService implements OnModuleInit {
  private readonly logger = new Logger(VerificationService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
    private readonly outbox: OutboxService,
    private readonly rate: RateLimitService,
    @Inject(VERIFICATION_SENDERS) private readonly senders: SenderRegistry,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    this.outbox.registerHandler("otp.send", (payload) =>
      this.deliverOtp(payload as { challengeId: string }),
    );
  }

  /**
   * Temporary OTP kill switch (docs/operations/OTP-CONFIRMATION-BYPASS.md):
   * when OTP_CONFIRMATION_DISABLED=true, redemptions confirm at creation —
   * the request is created and completed (points burned) in one transaction,
   * no challenge and no delivery. The min-price and redemption-cap guards in
   * createRedemptionTx still apply.
   */
  private get bypassOtp(): boolean {
    return this.config.get<boolean>("otp.confirmationDisabled") === true;
  }

  /* ---------------------------------------------------------------- */
  /* Start / resend                                                    */
  /* ---------------------------------------------------------------- */

  /** Creates the redemption request and the first code in one transaction. */
  async startRedemption(
    input: RedemptionInput,
  ): Promise<RedemptionStartResult> {
    const result = await this.db.transaction(async (tx) => {
      const request = await this.ledger.createRedemptionTx(tx, input);
      if (this.bypassOtp) {
        // Re-read: completeRedemptionTx returns the confirmed row — the
        // controller and the UI must see status "confirmed" immediately.
        const confirmed = await this.ledger.completeRedemptionTx(tx, request.id);
        this.logger.warn(
          `OTP bypass: redemption ${request.id} auto-confirmed (${input.pointsRequested} pts)`,
        );
        return { request: confirmed, channel: "none" as const };
      }
      const target = await this.resolveOtpTarget(tx, input.accountId);
      if (target.channel === "voice" && !target.phone) {
        throw new UnprocessableEntityException(
          "У участника нет ни привязанного мессенджера, ни телефона для звонка",
        );
      }
      const challenge = await this.createChallengeTx(tx, request.id, "redemption", target);
      await tx.insert(outboxEvents).values({
        eventType: "otp.send",
        payload: { challengeId: challenge.id } as Record<string, unknown>,
      });
      return { request, channel: target.channel };
    });
    void this.outbox.kick();
    return result;
  }

  /* ---------------------------------------------------------------- */
  /* MoySklad POS (Loyalty API 1.0)                                    */
  /* ---------------------------------------------------------------- */

  /**
   * Issues a redemption code for the MoySklad POS. No redemption request is
   * created — the sale finalize (/retaildemand) binds the redemption itself,
   * and the POS never echoes the code back, so this is a customer
   * notification (plus the receipt screen), not a check. Delivery is
   * synchronous — the register waits on the response — with the ADR 0024
   * voice fallback when the messenger fails. Returns the plaintext code,
   * as the Loyalty API response requires.
   */
  async startPosVerification(
    tenantSlug: string,
    tenantName: string,
    accountId: string,
  ): Promise<{ code: string; channel: string }> {
    if (this.bypassOtp) {
      return { code: "", channel: "none" };
    }
    const encKey = parseKey(this.config.getOrThrow<string>("otp.encryptionKey"), "OTP_ENCRYPTION_KEY");
    const created = await this.db.transaction(async (tx) => {
      const target = await this.resolveOtpTarget(tx, accountId);
      if (target.channel === "voice" && !target.phone) {
        throw new UnprocessableEntityException(
          "У участника нет ни привязанного мессенджера, ни телефона для звонка",
        );
      }
      const challenge = await this.createChallengeTx(tx, null, "pos", target);
      return { challenge, target, code: decrypt(challenge.codeEncrypted!, encKey) };
    });
    await this.deliverPosChallenge(created.challenge, created.code, created.target, tenantSlug, tenantName);
    return { code: created.code, channel: created.target.channel };
  }

  /** Synchronous delivery for the POS path (network calls outside any tx). */
  private async deliverPosChallenge(
    challenge: typeof verificationChallenges.$inferSelect,
    code: string,
    target: OtpTarget,
    tenantSlug: string,
    tenantName: string,
  ): Promise<void> {
    const send = async (
      channel: Channel,
      providerUserId: string | undefined,
      phone: string | undefined,
    ): Promise<void> => {
      const sender = this.senders[channel];
      if (!sender) throw new ServiceUnavailableException(`No sender for channel ${channel}`);
      const ttlLeft = Math.max(0, Math.round((challenge.expiresAt.getTime() - Date.now()) / 1000));
      const providerMessageId = await sender.send({
        tenantSlug,
        tenantName,
        channel,
        providerUserId,
        phone,
        code,
        ttlSeconds: ttlLeft,
        context: { kind: "redemption", pointsRequested: 0 },
      });
      await this.db
        .update(verificationChallenges)
        .set({ deliveredAt: new Date(), deliveryError: null, providerMessageId })
        .where(eq(verificationChallenges.id, challenge.id));
    };
    try {
      await send(target.channel, target.identityId ?? undefined, undefined);
      return;
    } catch (error) {
      if (target.channel === "voice" || !target.phone) throw error;
      this.logger.warn(
        `pos otp messenger delivery failed, falling back to voice: ${
          error instanceof Error ? error.message : "unknown"
        }`,
      );
    }
    // Paid-call guard (same as the outbox worker).
    const limit = this.config.get<number>("exolve.callsPerPhonePerHour") ?? 5;
    if (!this.rate.hit(`voice-otp:${target.phone}`, limit, VOICE_CALL_WINDOW_MS)) {
      await this.db
        .update(verificationChallenges)
        .set({ deliveryError: "Превышен лимит звонков на этот номер, попробуйте позже" })
        .where(eq(verificationChallenges.id, challenge.id));
      throw new ServiceUnavailableException("Превышен лимит звонков на этот номер");
    }
    // Recreate the challenge on the voice channel with the SAME code, so
    // what the customer hears is what the POS shows.
    const encKey = parseKey(this.config.getOrThrow<string>("otp.encryptionKey"), "OTP_ENCRYPTION_KEY");
    const hmacKey = parseKey(this.config.getOrThrow<string>("otp.hmacSecret"), "OTP_HMAC_SECRET");
    await this.db.transaction(async (tx) => {
      await tx
        .update(verificationChallenges)
        .set({ consumedAt: new Date(), codeEncrypted: null })
        .where(eq(verificationChallenges.id, challenge.id));
      await tx.insert(verificationChallenges).values({
        purpose: "pos",
        channel: "voice",
        phone: target.phone,
        codeHash: hmacHex(code, hmacKey),
        codeEncrypted: encrypt(code, encKey),
        maxAttempts: 5,
        expiresAt: challenge.expiresAt,
      });
    });
    try {
      await send("voice", undefined, target.phone);
    } catch (error) {
      await this.db
        .update(verificationChallenges)
        .set({ deliveryError: (error instanceof Error ? error.message : "unknown").slice(0, 300) })
        .where(eq(verificationChallenges.id, challenge.id));
      throw error;
    }
  }

  async resend(requestId: string): Promise<{ channel: string; expiresAt: Date }> {
    const result = await this.db.transaction(async (tx) => {
      const request = await this.lockPendingRequest(tx, requestId);
      let target = await this.resolveOtpTarget(tx, request.accountId);
      if (target.channel === "voice" && !target.phone) {
        throw new ServiceUnavailableException("Delivery target disappeared");
      }

      const existing = await tx
        .select({
          createdAt: verificationChallenges.createdAt,
          channel: verificationChallenges.channel,
          deliveryError: verificationChallenges.deliveryError,
        })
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

      // Cascade fallback (ADR 0024): a persistently failing messenger
      // delivery switches the resend to a voice call on the member phone.
      const latest = existing[0];
      if (
        latest.channel !== "voice" &&
        latest.deliveryError &&
        target.channel !== "voice" &&
        target.phone
      ) {
        this.logger.warn(
          `resend ${requestId}: switching cascade ${latest.channel} → voice after delivery failure`,
        );
        target = { ...target, channel: "voice", identityId: null };
      }

      const challenge = await this.createChallengeTx(tx, request.id, "redemption", target);
      await tx.insert(outboxEvents).values({
        eventType: "otp.send",
        payload: { challengeId: challenge.id } as Record<string, unknown>,
      });
      return { channel: target.channel, expiresAt: challenge.expiresAt };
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
  /* Registration OTP (ADR 0024)                                       */
  /* ---------------------------------------------------------------- */

  /**
   * First voice code for a cashier registration, created inside the
   * caller's registration transaction. No-op under the OTP bypass: the
   * confirm step then accepts any code without a challenge.
   */
  async createRegistrationChallengeTx(
    tx: Db,
    registrationId: string,
    phone: string,
  ) {
    if (this.bypassOtp) return null;
    const challenge = await this.createChallengeTx(tx, registrationId, "registration", {
      channel: "voice",
      identityId: null,
      phone,
    });
    await tx.insert(outboxEvents).values({
      eventType: "otp.send",
      payload: { challengeId: challenge.id } as Record<string, unknown>,
    });
    return challenge;
  }

  /** Repeated code for a registration: same limits as redemption resends. */
  async resendRegistrationOtp(
    registrationId: string,
    phone: string,
  ): Promise<{ expiresAt: Date }> {
    const result = await this.db.transaction(async (tx) => {
      const existing = await tx
        .select({ createdAt: verificationChallenges.createdAt })
        .from(verificationChallenges)
        .where(eq(verificationChallenges.registrationRequestId, registrationId))
        .orderBy(desc(verificationChallenges.createdAt));
      if (existing.length >= MAX_CHALLENGES_PER_REQUEST) {
        throw new ConflictException(
          "Слишком много кодов для этой заявки, начните регистрацию заново",
        );
      }
      const cooldownMs = Date.now() - existing[0].createdAt.getTime();
      if (cooldownMs < RESEND_COOLDOWN_SECONDS * 1000) {
        throw new ConflictException(
          `Подождите ${Math.ceil((RESEND_COOLDOWN_SECONDS * 1000 - cooldownMs) / 1000)} с перед повторной отправкой`,
        );
      }
      const challenge = await this.createChallengeTx(tx, registrationId, "registration", {
        channel: "voice",
        identityId: null,
        phone,
      });
      await tx.insert(outboxEvents).values({
        eventType: "otp.send",
        payload: { challengeId: challenge.id } as Record<string, unknown>,
      });
      return { expiresAt: challenge.expiresAt };
    });
    void this.outbox.kick();
    return result;
  }

  /**
   * Code verification inside the caller's registration-confirm transaction:
   * wrong-code counters MUST commit, so a mismatch returns a discriminated
   * result instead of throwing (same contract as redemption confirm).
   */
  async verifyRegistrationCodeTx(
    tx: Db,
    registrationId: string,
    code: string,
    meta: { ip?: string },
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (this.bypassOtp) return { ok: true };
    const [challenge] = await tx
      .select()
      .from(verificationChallenges)
      .where(
        and(
          eq(verificationChallenges.registrationRequestId, registrationId),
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
        ok: false,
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
    return { ok: true };
  }

  /** Delivery state of the latest code of a registration, for the cashier UI. */
  async statusForRegistration(registrationId: string): Promise<{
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
      .where(eq(verificationChallenges.registrationRequestId, registrationId))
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
  /* Outbox delivery                                                   */
  /* ---------------------------------------------------------------- */

  private async deliverOtp(payload: { challengeId: string }): Promise<void> {
    const [row] = await this.db
      .select({
        challenge: verificationChallenges,
        request: redemptionRequests,
        registration: memberRegistrations,
        tenantSlug: tenants.slug,
        tenantName: tenants.name,
        providerUserId: memberIdentities.providerUserId,
      })
      .from(verificationChallenges)
      .leftJoin(
        redemptionRequests,
        eq(redemptionRequests.id, verificationChallenges.redemptionRequestId),
      )
      .leftJoin(
        memberRegistrations,
        eq(memberRegistrations.id, verificationChallenges.registrationRequestId),
      )
      .innerJoin(
        tenants,
        eq(
          tenants.id,
          sql`coalesce(${redemptionRequests.tenantId}, ${memberRegistrations.tenantId})`,
        ),
      )
      // Voice challenges have no identity — the phone lives on the challenge.
      .leftJoin(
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
    const context =
      challenge.purpose === "registration"
        ? { kind: "registration" as const }
        : {
            kind: "redemption" as const,
            pointsRequested: row.request?.pointsRequested ?? 0,
          };

    // Paid-call guard: stop retrying a phone that already got its hourly
    // share of voice codes. Recorded as a delivery error without rethrow so
    // the outbox does not keep hammering Exolve until the window resets.
    if (challenge.channel === "voice") {
      const limit = this.config.get<number>("exolve.callsPerPhonePerHour") ?? 5;
      const allowed = this.rate.hit(
        `voice-otp:${challenge.phone}`,
        limit,
        VOICE_CALL_WINDOW_MS,
      );
      if (!allowed) {
        await this.db
          .update(verificationChallenges)
          .set({ deliveryError: "Превышен лимит звонков на этот номер, попробуйте позже" })
          .where(eq(verificationChallenges.id, challenge.id));
        return;
      }
    }

    const key = parseKey(this.config.getOrThrow<string>("otp.encryptionKey"), "OTP_ENCRYPTION_KEY");
    const code = decrypt(challenge.codeEncrypted, key);
    const sender = this.senders[challenge.channel as "telegram" | "max" | "voice"];
    if (!sender) {
      throw new ServiceUnavailableException(`No sender for channel ${challenge.channel}`);
    }
    let providerMessageId: string | null;
    try {
      providerMessageId = await sender.send({
        tenantSlug: row.tenantSlug,
        tenantName: row.tenantName,
        channel: challenge.channel as "telegram" | "max" | "voice",
        providerUserId: row.providerUserId ?? undefined,
        phone: challenge.phone ?? undefined,
        code,
        ttlSeconds: ttlLeft,
        context,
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
      .set({ deliveredAt: new Date(), deliveryError: null, providerMessageId })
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

  /**
   * Shared by all OTP purposes: deactivates previous active codes of the
   * scope and creates the next one for the cascade target. scopeId is null
   * for the MoySklad POS purpose ("pos") — those challenges stand alone,
   * the sale finalize never checks the code.
   */
  private async createChallengeTx(
    tx: Db,
    scopeId: string | null,
    purpose: "redemption" | "registration" | "pos",
    target: OtpTarget,
  ) {
    // Deactivate previous active codes of this scope (one active at a time).
    // POS challenges are scope-less (no request behind them) — nothing to
    // deactivate, and NULL keys never collide in the partial unique index.
    if (scopeId !== null) {
      await tx
        .update(verificationChallenges)
        .set({ consumedAt: new Date(), codeEncrypted: null })
        .where(
          and(
            eq(
              purpose === "redemption"
                ? verificationChallenges.redemptionRequestId
                : verificationChallenges.registrationRequestId,
              scopeId,
            ),
            isNull(verificationChallenges.consumedAt),
          ),
        );
    }

    const code = generateNumericCode(CODE_LENGTH);
    const hmacKey = parseKey(this.config.getOrThrow<string>("otp.hmacSecret"), "OTP_HMAC_SECRET");
    const encKey = parseKey(this.config.getOrThrow<string>("otp.encryptionKey"), "OTP_ENCRYPTION_KEY");

    const [challenge] = await tx
      .insert(verificationChallenges)
      .values({
        redemptionRequestId: purpose === "redemption" ? scopeId : null,
        registrationRequestId: purpose === "registration" ? scopeId : null,
        purpose,
        channel: target.channel,
        memberIdentityId: target.identityId,
        phone: target.channel === "voice" ? target.phone : null,
        codeHash: hmacHex(code, hmacKey),
        codeEncrypted: encrypt(code, encKey),
        maxAttempts: 5,
        expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000),
      })
      .returning();
    return challenge;
  }

  /**
   * Cascade target for the account owner (ADR 0024): bound telegram, then
   * bound max, otherwise a voice call to the member phone.
   */
  private async resolveOtpTarget(tx: Db, accountId: string): Promise<OtpTarget> {
    const [row] = await tx
      .select({
        identityId: memberIdentities.id,
        provider: memberIdentities.provider,
        phone: members.phone,
      })
      .from(accounts)
      .innerJoin(members, eq(members.id, accounts.memberId))
      .leftJoin(memberIdentities, eq(memberIdentities.memberId, members.id))
      .where(eq(accounts.id, accountId))
      .orderBy(
        sql`case when ${memberIdentities.provider} = 'telegram' then 0 when ${memberIdentities.provider} = 'max' then 1 else 2 end`,
      )
      .limit(1);
    if (!row) {
      throw new NotFoundException("Account not found");
    }
    if (row.provider === "telegram" || row.provider === "max") {
      return { channel: row.provider, identityId: row.identityId, phone: row.phone };
    }
    return { channel: "voice", identityId: null, phone: row.phone };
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
