import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { generatePairingCode } from '../common/crypto.js';
import { normalizePhone } from '../common/phone.js';
import { DB, type Db } from '../database/database.module.js';
import {
  identityRequests,
  memberIdentities,
  tenants,
} from '../database/schema.js';
import { parseInitData } from '../integrations/telegram/initdata.js';
import { TenantsService } from '../tenants/tenants.service.js';
import { MembersService } from '../members/members.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthenticatedEmployee } from '../auth/decorators/current-employee.decorator.js';
import { isUniqueViolation } from '../common/pg-errors.js';

export type IdentityRequestRow = typeof identityRequests.$inferSelect;

const INITDATA_MAX_AGE_SECONDS = 24 * 60 * 60;

export interface MiniAppIdentityRequestInput {
  tenantSlug: string;
  initData: string;
  phone: string;
}

export interface BotIdentityRequestInput {
  tenantSlug: string;
  telegramUserId: number;
  username?: string | null;
  phone: string;
}

type CreateRequestResult = {
  status: 'pending' | 'already_bound';
  requestId?: string;
  pairingCode?: string;
};

@Injectable()
export class IdentityRequestsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tenantsService: TenantsService,
    private readonly membersService: MembersService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Mini App entry point: the initData signature proves messenger account
   * ownership; the phone alone proves nothing — staff approve in person.
   */
  async createFromMiniApp(
    input: MiniAppIdentityRequestInput,
  ): Promise<CreateRequestResult> {
    const tenant = await this.tenantBySlug(input.tenantSlug);
    const botToken = this.telegramToken(tenant.slug);
    const parsed = parseInitData(
      input.initData,
      botToken,
      INITDATA_MAX_AGE_SECONDS,
    );
    if (!parsed.user || parsed.reject) {
      throw new UnauthorizedException('Invalid Telegram initData');
    }
    return this.createTelegramRequest(
      tenant,
      String(parsed.user.id),
      parsed.user.username ?? null,
      input.phone,
    );
  }

  /**
   * Chat-side bot entry point (service-token guarded): the trusted bot server
   * passes the Telegram user id straight from the update. The approval step is
   * identical to the Mini App path — staff verify the person in store.
   */
  async createFromBot(
    input: BotIdentityRequestInput,
  ): Promise<CreateRequestResult> {
    const tenant = await this.tenantBySlug(input.tenantSlug);
    return this.createTelegramRequest(
      tenant,
      String(input.telegramUserId),
      input.username ?? null,
      input.phone,
    );
  }

  /** Shared Mini App / bot path: conflict checks, then a pending request. */
  private async createTelegramRequest(
    tenant: typeof tenants.$inferSelect,
    providerUserId: string,
    username: string | null,
    phoneInput: string,
  ): Promise<CreateRequestResult> {
    const phone = normalizePhone(phoneInput);

    const member = await this.membersService.findByPhone(tenant.id, phone);
    if (member) {
      const existing = await this.db
        .select()
        .from(memberIdentities)
        .where(
          and(
            eq(memberIdentities.memberId, member.member.id),
            eq(memberIdentities.provider, 'telegram'),
          ),
        )
        .limit(1);
      if (existing.length > 0) {
        if (existing[0].providerUserId === providerUserId) {
          return { status: 'already_bound' };
        }
        throw new ConflictException(
          'К этому участнику уже привязан другой Telegram-аккаунт',
        );
      }
    }

    const values = {
      tenantId: tenant.id,
      provider: 'telegram',
      providerUserId,
      providerUsername: username,
      phone,
    };
    try {
      const [request] = await this.db
        .insert(identityRequests)
        .values({ ...values, pairingCode: generatePairingCode() })
        .returning();
      return {
        status: 'pending',
        requestId: request.id,
        pairingCode: request.pairingCode,
      };
    } catch (error) {
      if (isUniqueViolation(error)) {
        // pairing code collision — one retry with a fresh code
        const [request] = await this.db
          .insert(identityRequests)
          .values({ ...values, pairingCode: generatePairingCode() })
          .returning();
        return {
          status: 'pending',
          requestId: request.id,
          pairingCode: request.pairingCode,
        };
      }
      throw error;
    }
  }

  /** Staff approves after verifying the person in store (tenant admins only). */
  async approve(
    requestId: string,
    actor: AuthenticatedEmployee,
    note?: string,
  ): Promise<{ memberId: string }> {
    const request = await this.mustPending(requestId);
    if (actor.role !== 'super_admin' && actor.tenantId !== request.tenantId) {
      throw new NotFoundException('Request not found');
    }

    const member = await this.membersService.findByPhone(
      request.tenantId,
      request.phone,
    );
    if (!member) {
      throw new NotFoundException(
        'Участник с таким телефоном не найден — зарегистрируйте его сначала',
      );
    }

    const existing = await this.db
      .select()
      .from(memberIdentities)
      .where(
        and(
          eq(memberIdentities.memberId, member.member.id),
          eq(memberIdentities.provider, request.provider),
        ),
      )
      .limit(1);
    if (
      existing.length > 0 &&
      existing[0].providerUserId !== request.providerUserId
    ) {
      throw new ConflictException(
        'У участника уже привязан другой аккаунт этого мессенджера',
      );
    }

    const memberId = await this.db.transaction(async (tx) => {
      if (existing.length === 0) {
        await tx.insert(memberIdentities).values({
          memberId: member.member.id,
          provider: request.provider,
          providerUserId: request.providerUserId,
          verifiedAt: new Date(),
        });
      }
      await tx
        .update(identityRequests)
        .set({
          status: 'approved',
          memberId: member.member.id,
          reviewedBy: actor.id,
          reviewNote: note ?? null,
          reviewedAt: new Date(),
        })
        .where(eq(identityRequests.id, requestId));
      return member.member.id;
    });

    this.audit.record({
      actor,
      tenantId: request.tenantId,
      action: 'identity.bound',
      entityType: 'member',
      entityId: memberId,
      details: {
        provider: request.provider,
        providerUserId: request.providerUserId,
        phone: request.phone,
        // The pairing code is a one-time credential — never logged.
      },
    });
    return { memberId };
  }

  async reject(
    requestId: string,
    actor: AuthenticatedEmployee,
    note?: string,
  ): Promise<void> {
    const request = await this.mustPending(requestId);
    if (actor.role !== 'super_admin' && actor.tenantId !== request.tenantId) {
      throw new NotFoundException('Request not found');
    }
    await this.db
      .update(identityRequests)
      .set({
        status: 'rejected',
        reviewedBy: actor.id,
        reviewNote: note ?? null,
        reviewedAt: new Date(),
      })
      .where(eq(identityRequests.id, requestId));
    this.audit.record({
      actor,
      tenantId: request.tenantId,
      action: 'identity.rejected',
      entityType: 'identity_request',
      entityId: requestId,
      details: {
        provider: request.provider,
        phone: request.phone,
        note: note ?? null,
      },
    });
  }

  async list(
    tenantId: string | null,
    status?: string,
  ): Promise<IdentityRequestRow[]> {
    const rows = await this.db
      .select()
      .from(identityRequests)
      .where(tenantId ? eq(identityRequests.tenantId, tenantId) : undefined)
      .orderBy(desc(identityRequests.createdAt))
      .limit(200);
    return status ? rows.filter((r) => r.status === status) : rows;
  }

  private async mustPending(requestId: string): Promise<IdentityRequestRow> {
    const [row] = await this.db
      .select()
      .from(identityRequests)
      .where(eq(identityRequests.id, requestId))
      .limit(1);
    if (!row) throw new NotFoundException('Request not found');
    if (row.status !== 'pending') {
      throw new ConflictException(`Заявка уже ${row.status}`);
    }
    return row;
  }

  private async tenantBySlug(slug: string) {
    const rows = await this.db
      .select()
      .from(tenants)
      .where(eq(tenants.slug, slug))
      .limit(1);
    if (rows.length === 0) throw new NotFoundException('Unknown network');
    return rows[0];
  }

  private telegramToken(slug: string): string {
    const name = `TELEGRAM_BOT_TOKEN_${slug.toUpperCase().replace(/-/g, '_')}`;
    const token = process.env[name];
    if (!token || !token.trim()) {
      throw new ServiceUnavailableException(
        `Telegram bot is not configured for ${slug}`,
      );
    }
    return token.trim();
  }
}
