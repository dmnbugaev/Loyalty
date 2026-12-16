import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
} from "@nestjs/common";
import { and, desc, eq, isNull, lt } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { isUniqueViolation, uniqueViolationConstraint } from "../common/pg-errors.js";
import { AuditService } from "../audit/audit.service.js";
import type { AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { normalizePhone } from "../common/phone.js";
import { accounts, memberRegistrations, members, verificationChallenges } from "../database/schema.js";
import { insertMemberTx } from "./member-create-tx.js";
import { LedgerService } from "../ledger/ledger.service.js";
import { OutboxService } from "../outbox/outbox.service.js";
import { VerificationService } from "../verification/verification.service.js";

/** How long a pending cashier registration stays confirmable. */
export const REGISTRATION_TTL_MINUTES = 15;

export interface CashierRegistrationInput {
  tenantId: string;
  employeeId: string;
  storeId: string;
  phone: string;
  lastName?: string | null;
  firstName?: string | null;
  middleName?: string | null;
}

export type RegistrationRow = typeof memberRegistrations.$inferSelect;

export interface RegistrationOtpStatus {
  channel: string;
  status: "pending" | "sent" | "failed";
  sentAt: Date | null;
  lastError: string | null;
}

export interface RegistrationConfirmResult {
  status: "confirmed";
  memberId: string;
  cardNumber: number | null;
  balancePoints: number;
  /** True when the registration had already been confirmed before. */
  replay: boolean;
}

/**
 * Cashier-initiated member registration (ADR 0024): the cashier enters the
 * client's phone, the client confirms it with a code spoken over an Exolve
 * voice call, and only then is the card (member + account + MoySklad
 * counterparty) created — with the welcome bonus, same as an admin-panel
 * card. ADR 0019 deliberately removed staff member creation; this flow
 * reverses that deliberately, with phone ownership proven by the OTP.
 */
@Injectable()
export class MemberRegistrationsService {
  private readonly logger = new Logger(MemberRegistrationsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
    private readonly outbox: OutboxService,
    @Inject(forwardRef(() => VerificationService))
    private readonly verification: VerificationService,
    private readonly audit: AuditService,
  ) {}

  /** Creates the registration and places the first voice call, atomically. */
  async start(
    input: CashierRegistrationInput,
    meta: { actor: AuthenticatedEmployee; ip?: string },
  ): Promise<RegistrationRow> {
    const phone = normalizePhone(input.phone);
    const [existingMember] = await this.db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.tenantId, input.tenantId), eq(members.phone, phone)))
      .limit(1);
    if (existingMember) {
      throw new ConflictException(
        "Карточка с этим телефоном уже существует в сети — найдите её по телефону",
      );
    }
    const [existing] = await this.db
      .select({ id: memberRegistrations.id })
      .from(memberRegistrations)
      .where(
        and(
          eq(memberRegistrations.tenantId, input.tenantId),
          eq(memberRegistrations.phone, phone),
          eq(memberRegistrations.status, "pending_verification"),
        ),
      )
      .limit(1);
    if (existing) {
      throw new ConflictException(
        "Для этого телефона уже есть активная заявка на регистрацию",
      );
    }

    const registration = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(memberRegistrations)
        .values({
          tenantId: input.tenantId,
          storeId: input.storeId,
          employeeId: input.employeeId,
          phone,
          lastName: input.lastName ?? null,
          firstName: input.firstName ?? null,
          middleName: input.middleName ?? null,
          expiresAt: new Date(Date.now() + REGISTRATION_TTL_MINUTES * 60 * 1000),
        })
        .returning();
      await this.verification.createRegistrationChallengeTx(tx, row.id, phone);
      await this.audit.recordTx(tx, {
        tenantId: input.tenantId,
        actor: meta.actor,
        action: "ops.member_registration.start",
        entityType: "member_registration",
        entityId: row.id,
        details: { phone, storeId: input.storeId },
        ip: meta.ip,
      });
      return row;
    });
    void this.outbox.kick();
    return registration;
  }

  /** Registration + OTP delivery state for the cashier UI polling. */
  async status(
    registrationId: string,
  ): Promise<{ registration: RegistrationRow; otp: RegistrationOtpStatus | null }> {
    const registration = await this.findRegistration(registrationId);
    const otp = await this.verification.statusForRegistration(registrationId);
    return { registration, otp };
  }

  /**
   * Single transaction: verify the code, create the card, close the
   * registration. A repeated confirm after success answers idempotently.
   */
  async confirm(
    registrationId: string,
    code: string,
    input: { tenantId: string; actor: AuthenticatedEmployee; ip?: string },
  ): Promise<RegistrationConfirmResult> {
    const outcome = await this.db.transaction<
      | { ok: true; result: RegistrationConfirmResult }
      | { ok: false; message: string }
    >(async (tx) => {
      const [registration] = await tx
        .select()
        .from(memberRegistrations)
        .where(eq(memberRegistrations.id, registrationId))
        .limit(1)
        .for("update");
      if (!registration) throw new NotFoundException("Registration not found");
      if (registration.tenantId !== input.tenantId) {
        throw new NotFoundException("Registration not found");
      }
      if (registration.status === "confirmed" && registration.memberId) {
        const card = await this.memberCard(tx, registration.memberId);
        return { ok: true, result: { ...card, status: "confirmed", replay: true } };
      }
      if (registration.status !== "pending_verification") {
        throw new ConflictException(`Заявка уже ${registration.status}`);
      }
      if (registration.expiresAt.getTime() <= Date.now()) {
        throw new ConflictException("Заявка истекла, начните регистрацию заново");
      }

      const verify = await this.verification.verifyRegistrationCodeTx(
        tx,
        registrationId,
        code,
        { ip: input.ip },
      );
      if (!verify.ok) {
        return { ok: false, message: verify.message };
      }

      // The card is created with the cashier source; the welcome bonus is
      // granted best-effort after the commit, like other staff creations.
      let card: { memberId: string; cardNumber: number | null; balancePoints: number };
      try {
        const created = await insertMemberTx(
          tx,
          {
            phone: registration.phone,
            lastName: registration.lastName,
            firstName: registration.firstName,
            middleName: registration.middleName,
          },
          registration.tenantId,
          "cashier_panel",
        );
        card = {
          memberId: created.member.id,
          cardNumber: created.member.cardNumber,
          balancePoints: created.account.balancePoints,
        };
      } catch (error) {
        // Someone created a card on this phone while the code was pending.
        if (
          uniqueViolationConstraint(error) === "members_tenant_phone_key" ||
          isUniqueViolation(error)
        ) {
          throw new ConflictException(
            "Карточка с этим телефоном уже существует в сети — найдите её по телефону",
          );
        }
        throw error;
      }

      await tx
        .update(memberRegistrations)
        .set({ status: "confirmed", memberId: card.memberId, updatedAt: new Date() })
        .where(eq(memberRegistrations.id, registrationId));
      await this.audit.recordTx(tx, {
        tenantId: registration.tenantId,
        actor: input.actor,
        action: "ops.member_registration.confirm",
        entityType: "member_registration",
        entityId: registrationId,
        details: { memberId: card.memberId, cardNumber: card.cardNumber },
        ip: input.ip,
      });
      return {
        ok: true,
        result: { ...card, status: "confirmed", replay: false },
      };
    });

    if (!outcome.ok) {
      throw new ConflictException(outcome.message);
    }
    if (!outcome.result.replay) {
      // Best effort, like MembersService.grantWelcomeBonus: the card must
      // exist even if the bonus fails — the idempotency key heals the gap.
      try {
        const bonus = await this.ledger.welcomeAccrual(
          input.tenantId,
          outcome.result.memberId,
        );
        if (bonus.granted > 0) {
          outcome.result.balancePoints += bonus.granted;
          this.logger.log(
            `welcome bonus +${bonus.granted} for member ${outcome.result.memberId}`,
          );
        }
      } catch (error) {
        this.logger.error(
          `welcome bonus failed for member ${outcome.result.memberId}: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        );
      }
    }
    return outcome.result;
  }

  /** Repeated voice code for a pending registration. */
  async resend(registrationId: string): Promise<{ expiresAt: Date }> {
    const registration = await this.findRegistration(registrationId);
    if (registration.status !== "pending_verification") {
      throw new ConflictException(`Заявка уже ${registration.status}`);
    }
    if (registration.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException("Заявка истекла, начните регистрацию заново");
    }
    return this.verification.resendRegistrationOtp(registrationId, registration.phone);
  }

  /** Cancels a pending registration and kills its active code. */
  async cancel(
    registrationId: string,
    reason: string | null,
    meta: { tenantId: string; actor: AuthenticatedEmployee; ip?: string },
  ): Promise<RegistrationRow> {
    return this.db.transaction(async (tx) => {
      const [registration] = await tx
        .select()
        .from(memberRegistrations)
        .where(eq(memberRegistrations.id, registrationId))
        .limit(1)
        .for("update");
      if (!registration) throw new NotFoundException("Registration not found");
      if (registration.tenantId !== meta.tenantId) {
        throw new NotFoundException("Registration not found");
      }
      if (registration.status !== "pending_verification") {
        throw new ConflictException(`Заявка уже ${registration.status}`);
      }
      await tx
        .update(verificationChallenges)
        .set({ consumedAt: new Date(), codeEncrypted: null })
        .where(
          and(
            eq(verificationChallenges.registrationRequestId, registrationId),
            isNull(verificationChallenges.consumedAt),
          ),
        );
      const [row] = await tx
        .update(memberRegistrations)
        .set({ status: "cancelled", cancelReason: reason, updatedAt: new Date() })
        .where(eq(memberRegistrations.id, registrationId))
        .returning();
      await this.audit.recordTx(tx, {
        tenantId: meta.tenantId,
        actor: meta.actor,
        action: "ops.member_registration.cancel",
        entityType: "member_registration",
        entityId: registrationId,
        details: { reason },
        ip: meta.ip,
      });
      return row;
    });
  }

  /** Sweeper hook: expires overdue pending registrations. */
  async expireOverdue(): Promise<void> {
    const expired = await this.db
      .update(memberRegistrations)
      .set({ status: "expired", updatedAt: new Date() })
      .where(
        and(
          eq(memberRegistrations.status, "pending_verification"),
          lt(memberRegistrations.expiresAt, new Date()),
        ),
      )
      .returning({ id: memberRegistrations.id });
    if (expired.length > 0) {
      this.logger.log(`expired ${expired.length} overdue member registration(s)`);
    }
  }

  private async findRegistration(registrationId: string): Promise<RegistrationRow> {
    const [row] = await this.db
      .select()
      .from(memberRegistrations)
      .where(eq(memberRegistrations.id, registrationId))
      .orderBy(desc(memberRegistrations.createdAt))
      .limit(1);
    if (!row) throw new NotFoundException("Registration not found");
    return row;
  }

  private async memberCard(
    tx: Db,
    memberId: string,
  ): Promise<{ memberId: string; cardNumber: number | null; balancePoints: number }> {
    const [row] = await tx
      .select({
        memberId: members.id,
        cardNumber: members.cardNumber,
        balancePoints: accounts.balancePoints,
      })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(eq(members.id, memberId))
      .limit(1);
    if (!row) throw new NotFoundException("Member not found");
    return row;
  }
}
