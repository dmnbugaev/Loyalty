import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

/**
 * Loyalty platform schema (see docs/architecture/DATABASE.md, ADR 0004/0005).
 *
 * Conventions: uuidv7 primary keys (native in PostgreSQL 18; a compatible
 * function with the same name is created for dev on PostgreSQL 16 in the
 * first migration), snake_case names via drizzle casing, money as kopecks
 * (bigint), points as integers, timestamptz everywhere.
 */

const id = () =>
  uuid()
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () =>
  timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow();
const updatedAt = () =>
  timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow();

/* ------------------------------------------------------------------ */
/* Tenants, stores, employees                                          */
/* ------------------------------------------------------------------ */

export const tenants = pgTable(
  'tenants',
  {
    id: id(),
    slug: text().notNull(),
    name: text().notNull(),
    status: text().notNull().default('active'),
    /** Network-level defaults: accrual percent, redemption caps, code TTL… */
    settings: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('tenants_slug_key').on(t.slug),
    check('tenants_slug_format', sql`${t.slug} ~ '^[a-z0-9-]+$'`),
    check('tenants_status', sql`${t.status} in ('active', 'suspended')`),
  ],
);

export const stores = pgTable(
  'stores',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** MoySklad store UUID, when the point exists there. */
    externalId: text(),
    name: text().notNull(),
    address: text().notNull(),
    city: text().notNull(),
    status: text().notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('stores_tenant_idx').on(t.tenantId),
    uniqueIndex('stores_tenant_external_key')
      .on(t.tenantId, t.externalId)
      .where(sql`external_id is not null`),
    check('stores_status', sql`${t.status} in ('active', 'closed')`),
  ],
);

export const employees = pgTable(
  'employees',
  {
    id: id(),
    /** NULL only for platform-level super admins. */
    tenantId: uuid().references(() => tenants.id, { onDelete: 'restrict' }),
    login: text().notNull(),
    passwordHash: text().notNull(),
    fullName: text().notNull(),
    role: text().notNull(),
    status: text().notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('employees_login_key').on(t.login),
    uniqueIndex('employees_singleton_role_active_key')
      .on(t.tenantId, t.role)
      .where(
        sql`${t.status} = 'active' and ${t.role} in ('tenant_admin', 'director', 'marketer', 'smm')`,
      ),
    index('employees_tenant_idx').on(t.tenantId),
    check(
      'employees_role',
      sql`${t.role} in ('super_admin', 'tenant_admin', 'director', 'marketer', 'smm', 'cashier')`,
    ),
    check('employees_status', sql`${t.status} in ('active', 'disabled')`),
  ],
);

export const employeeStoreAccess = pgTable(
  'employee_store_access',
  {
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.employeeId, t.storeId] }),
    index('employee_store_access_store_idx').on(t.storeId),
  ],
);

export const employeeLoginHistory = pgTable(
  'employee_login_history',
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    ip: text(),
    userAgent: text(),
    success: boolean().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('employee_login_history_employee_idx').on(t.employeeId, t.createdAt),
  ],
);

/* ------------------------------------------------------------------ */
/* Members                                                             */
/* ------------------------------------------------------------------ */

export const members = pgTable(
  'members',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** Normalized phone: 7XXXXXXXXXX; null after anonymization (ADR 0025). */
    phone: text(),
    lastName: text(),
    firstName: text(),
    middleName: text(),
    /** ISO date, nullable: import may not know it. */
    birthDate: date({ mode: 'string' }),
    status: text().notNull().default('active'),
    source: text().notNull(),
    /**
     * When personal data was erased (anonymization, ADR 0025): the member row
     * stays for the append-only ledger, but phone/name/identities are gone.
     */
    anonymizedAt: timestamp({ withTimezone: true, mode: 'date' }),
    /**
     * Short member card number (7 digits from 1000001), unique per tenant —
     * the cashier-facing identifier scanned/typed at the workstation (ADR 0010).
     */
    cardNumber: integer(),
    /** External card refs: { teycaUserId?, msCounterpartyId? }. */
    externalRefs: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /**
     * Personal fixed cashback override, percent 0..30 (the system-wide
     * ceiling, rules-engine.MAX_CASHBACK_PERCENT); NULL = tiered by spend.
     * When set it replaces the computed percent in accruals, previews and
     * client surfaces; an active accrual promotion still overrides it.
     */
    fixedCashbackPercent: integer(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('members_tenant_phone_key').on(t.tenantId, t.phone),
    uniqueIndex('members_tenant_card_number_key').on(t.tenantId, t.cardNumber),
    index('members_tenant_status_idx').on(t.tenantId, t.status),
    check('members_phone_format', sql`${t.phone} ~ '^7[0-9]{10}$'`),
    check('members_status', sql`${t.status} in ('active', 'blocked')`),
    check(
      'members_fixed_cashback_percent_range',
      sql`${t.fixedCashbackPercent} is null or ${t.fixedCashbackPercent} between 0 and 30`,
    ),
    check(
      'members_source',
      sql`${t.source} in ('miniapp_telegram', 'miniapp_max', 'website', 'admin_panel', 'cashier_panel', 'import_teyca', 'import_moysklad', 'manual')`,
    ),
  ],
);

export const memberIdentities = pgTable(
  'member_identities',
  {
    id: id(),
    memberId: uuid()
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    provider: text().notNull(),
    providerUserId: text().notNull(),
    /** When the owner proved control of the messenger account. */
    verifiedAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('member_identities_member_provider_key').on(
      t.memberId,
      t.provider,
    ),
    uniqueIndex('member_identities_tenant_provider_user_key').on(
      t.tenantId,
      t.provider,
      t.providerUserId,
    ),
    index('member_identities_provider_uid_idx').on(
      t.provider,
      t.providerUserId,
    ),
    check(
      'member_identities_provider',
      sql`${t.provider} in ('telegram', 'max')`,
    ),
  ],
);

export const memberConsents = pgTable(
  'member_consents',
  {
    id: id(),
    memberId: uuid()
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    consentType: text().notNull(),
    version: text().notNull(),
    grantedAt: timestamp({ withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp({ withTimezone: true, mode: 'date' }),
  },
  (t) => [index('member_consents_member_idx').on(t.memberId, t.consentType)],
);

/* ------------------------------------------------------------------ */
/* Accounts and ledger                                                 */
/* ------------------------------------------------------------------ */

export const accounts = pgTable(
  'accounts',
  {
    id: id(),
    memberId: uuid()
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    status: text().notNull().default('active'),
    /** Must always equal the sum of ledger entries (reconciliation job). */
    balancePoints: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('accounts_member_key').on(t.memberId),
    index('accounts_tenant_status_idx').on(t.tenantId, t.status),
    check('accounts_status', sql`${t.status} in ('active', 'blocked')`),
    check('accounts_balance_non_negative', sql`${t.balancePoints} >= 0`),
  ],
);

export const purchases = pgTable(
  'purchases',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: 'restrict' }),
    memberId: uuid()
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    /** Receipt number or another sale identifier, unique per store. */
    externalRef: text(),
    /** Purchase amount in kopecks. */
    amountMinor: bigint({ mode: 'number' }).notNull(),
    /**
     * Optional basket lines recorded at accrual (cashier workstation sales):
     * [{ productId, qty, unitPriceMinor }] — the basis for product refunds.
     */
    basket: jsonb(),
    purchasedAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
    recordedBy: uuid().references(() => employees.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('purchases_tenant_store_ref_key')
      .on(t.tenantId, t.storeId, t.externalRef)
      .where(sql`external_ref is not null`),
    index('purchases_member_idx').on(t.memberId, t.purchasedAt),
    index('purchases_store_idx').on(t.storeId, t.purchasedAt),
    check('purchases_amount_positive', sql`${t.amountMinor} > 0`),
  ],
);

/**
 * Refunds of a purchase (РМК «Возврат», Teyca parity): a sale can be
 * returned in parts — by amount or by basket lines. Each row is one refund
 * act; the ledger keeps compensating entries linked via related_entry_id,
 * this table carries the money/line bookkeeping the caps are computed from.
 */
export const purchaseRefunds = pgTable(
  'purchase_refunds',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    purchaseId: uuid()
      .notNull()
      .references(() => purchases.id, { onDelete: 'restrict' }),
    employeeId: uuid().references(() => employees.id, { onDelete: 'set null' }),
    /** Money returned to the buyer, kopecks. */
    amountMinor: bigint({ mode: 'number' }).notNull(),
    /** Accrual points reversed by this refund (>= 0). */
    pointsReversed: integer().notNull().default(0),
    /** Spent points given back to the buyer by this refund (>= 0). */
    pointsReturned: integer().notNull().default(0),
    /** Returned lines [{ productId, qty }] of a product-based refund. */
    lines: jsonb(),
    reason: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index('purchase_refunds_purchase_idx').on(t.purchaseId, t.createdAt),
    check('purchase_refunds_amount_positive', sql`${t.amountMinor} > 0`),
    check(
      'purchase_refunds_points_non_negative',
      sql`${t.pointsReversed} >= 0 and ${t.pointsReturned} >= 0`,
    ),
  ],
);

export const redemptionRequests = pgTable(
  'redemption_requests',
  {
    id: id(),
    accountId: uuid()
      .notNull()
      .references(() => accounts.id, { onDelete: 'restrict' }),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: 'restrict' }),
    /**
     * Null for system/POS redemptions (MoySklad Loyalty API): no Loya
     * employee stands behind the till.
     */
    employeeId: uuid().references(() => employees.id, { onDelete: 'restrict' }),
    /** Purchase amount in kopecks (what the redemption is applied to). */
    purchaseAmountMinor: bigint({ mode: 'number' }).notNull(),
    pointsRequested: integer().notNull(),
    /**
     * Purchase the redemption belonged to, back-filled when the cashier
     * station completes the sale (accrual) — drives refund compensation.
     */
    purchaseId: uuid().references(() => purchases.id, { onDelete: 'set null' }),
    /**
     * Optional basket lines for minimum-price checks:
     * [{ productId, qty, unitPriceMinor }] referencing moysklad_products.
     */
    basket: jsonb(),
    /**
     * Point cap computed from the basket's minimum prices, fixed when the
     * request is created and re-enforced on completion (ADR 0008).
     */
    minPriceCapPoints: integer(),
    status: text().notNull().default('pending_verification'),
    expiresAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
    cancelReason: text(),
    idempotencyKey: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('redemption_requests_account_idx').on(t.accountId, t.createdAt),
    index('redemption_requests_status_expires_idx').on(t.status, t.expiresAt),
    index('redemption_requests_tenant_idx').on(t.tenantId, t.createdAt),
    uniqueIndex('redemption_requests_idempotency_key')
      .on(t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
    check(
      'redemption_requests_status',
      sql`${t.status} in ('pending_verification', 'confirmed', 'cancelled', 'expired', 'rejected')`,
    ),
    check('redemption_requests_points_positive', sql`${t.pointsRequested} > 0`),
    check(
      'redemption_requests_amount_positive',
      sql`${t.purchaseAmountMinor} > 0`,
    ),
  ],
);

/**
 * Cashier-initiated member registration: the cashier enters the client's
 * phone, the client confirms it with an OTP spoken over a voice call (ADR
 * 0024). The member card itself is created only when the code is confirmed.
 */
export const memberRegistrations = pgTable(
  'member_registrations',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: 'restrict' }),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, { onDelete: 'restrict' }),
    /** Normalized phone: 7XXXXXXXXXX — the OTP voice-call destination. */
    phone: text().notNull(),
    lastName: text(),
    firstName: text(),
    middleName: text(),
    status: text().notNull().default('pending_verification'),
    /** The member card created on confirmation (restrict: keep the link). */
    memberId: uuid().references(() => members.id, { onDelete: 'restrict' }),
    expiresAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
    cancelReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('member_registrations_active_phone_key')
      .on(t.tenantId, t.phone)
      .where(sql`status = 'pending_verification'`),
    index('member_registrations_status_expires_idx').on(t.status, t.expiresAt),
    index('member_registrations_tenant_idx').on(t.tenantId, t.createdAt),
    check(
      'member_registrations_status',
      sql`${t.status} in ('pending_verification', 'confirmed', 'cancelled', 'expired')`,
    ),
    check(
      'member_registrations_phone_format',
      sql`${t.phone} ~ '^7[0-9]{10}$'`,
    ),
    check(
      'member_registrations_confirmed_member',
      sql`${t.status} <> 'confirmed' or ${t.memberId} is not null`,
    ),
  ],
);

export const verificationChallenges = pgTable(
  'verification_challenges',
  {
    id: id(),
    /** Redemption OTP scope; null for registration OTPs. */
    redemptionRequestId: uuid().references(() => redemptionRequests.id, {
      onDelete: 'cascade',
    }),
    /** Cashier registration OTP scope; null for redemption OTPs. */
    registrationRequestId: uuid().references(() => memberRegistrations.id, {
      onDelete: 'cascade',
    }),
    /** What the code protects; must agree with which scope FK is set. */
    purpose: text().notNull().default('redemption'),
    channel: text().notNull(),
    /** Messenger delivery target; null for the voice channel. */
    memberIdentityId: uuid().references(() => memberIdentities.id, {
      onDelete: 'restrict',
    }),
    /** Voice channel destination (7XXXXXXXXXX); null for messenger channels. */
    phone: text(),
    /** Provider message id (e.g. Exolve call_id), set on successful delivery. */
    providerMessageId: text(),
    /** HMAC-SHA256 of the code — used for verification. */
    codeHash: text().notNull(),
    /**
     * AES-256-GCM encrypted code for the outbox delivery worker (the raw
     * code is never stored or logged in the clear). Null once consumed.
     */
    codeEncrypted: text(),
    attemptsUsed: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(5),
    expiresAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp({ withTimezone: true, mode: 'date' }),
    /** Set by the outbox worker on successful messenger delivery. */
    deliveredAt: timestamp({ withTimezone: true, mode: 'date' }),
    /** Last delivery error; cleared when a retry succeeds. */
    deliveryError: text(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('verification_challenges_active_key')
      .on(t.redemptionRequestId)
      .where(sql`consumed_at is null`),
    uniqueIndex('verification_challenges_registration_active_key')
      .on(t.registrationRequestId)
      .where(sql`consumed_at is null and registration_request_id is not null`),
    index('verification_challenges_expires_idx').on(t.expiresAt),
    check(
      'verification_challenges_channel',
      sql`${t.channel} in ('telegram', 'max', 'voice')`,
    ),
    check(
      'verification_challenges_purpose',
      sql`${t.purpose} in ('redemption', 'registration', 'pos')`,
    ),
    check(
      'verification_challenges_attempts',
      sql`${t.attemptsUsed} >= 0 and ${t.maxAttempts} between 1 and 20`,
    ),
    check(
      'verification_challenges_scope',
      sql`(${t.purpose} = 'redemption' and ${t.redemptionRequestId} is not null and ${t.registrationRequestId} is null)
        or (${t.purpose} = 'registration' and ${t.registrationRequestId} is not null and ${t.redemptionRequestId} is null)
        or (${t.purpose} = 'pos' and ${t.redemptionRequestId} is null and ${t.registrationRequestId} is null)`,
    ),
    check(
      'verification_challenges_target',
      sql`(${t.channel} = 'voice' and ${t.memberIdentityId} is null and ${t.phone} is not null)
        or (${t.channel} in ('telegram', 'max') and ${t.memberIdentityId} is not null and ${t.phone} is null)`,
    ),
    check(
      'verification_challenges_phone_format',
      sql`${t.phone} is null or ${t.phone} ~ '^7[0-9]{10}$'`,
    ),
  ],
);

export const verificationAttempts = pgTable(
  'verification_attempts',
  {
    id: id(),
    challengeId: uuid()
      .notNull()
      .references(() => verificationChallenges.id, { onDelete: 'cascade' }),
    outcome: text().notNull(),
    ip: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index('verification_attempts_challenge_idx').on(t.challengeId, t.createdAt),
    check(
      'verification_attempts_outcome',
      sql`${t.outcome} in ('ok', 'wrong_code', 'expired', 'no_attempts', 'cancelled')`,
    ),
  ],
);

export const loyaltyRules = pgTable(
  'loyalty_rules',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    name: text().notNull(),
    ruleType: text().notNull(),
    parameters: jsonb().notNull(),
    priority: integer().notNull().default(100),
    status: text().notNull().default('draft'),
    validFrom: timestamp({ withTimezone: true, mode: 'date' }),
    validTo: timestamp({ withTimezone: true, mode: 'date' }),
    version: integer().notNull().default(1),
    createdBy: uuid().references(() => employees.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('loyalty_rules_tenant_status_idx').on(
      t.tenantId,
      t.status,
      t.priority,
    ),
    check(
      'loyalty_rules_status',
      sql`${t.status} in ('draft', 'active', 'archived')`,
    ),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: id(),
    accountId: uuid()
      .notNull()
      .references(() => accounts.id, { onDelete: 'restrict' }),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    entryType: text().notNull(),
    /** Signed delta, never zero. */
    points: integer().notNull(),
    balanceBefore: integer().notNull(),
    balanceAfter: integer().notNull(),
    storeId: uuid().references(() => stores.id, { onDelete: 'restrict' }),
    /** Initiator; NULL for system/import entries. */
    employeeId: uuid().references(() => employees.id, { onDelete: 'set null' }),
    source: text().notNull(),
    purchaseId: uuid().references(() => purchases.id, { onDelete: 'restrict' }),
    redemptionRequestId: uuid().references(() => redemptionRequests.id, {
      onDelete: 'restrict',
    }),
    /** Compensating entry link (refunds, corrections). */
    relatedEntryId: uuid().references((): AnyPgColumn => ledgerEntries.id, {
      onDelete: 'restrict',
    }),
    /** Mandatory for manual adjustments. */
    reason: text(),
    /** Applied rule snapshot (loyalty rule / promotion version). */
    ruleSnapshot: jsonb(),
    idempotencyKey: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_entries_account_created_idx').on(t.accountId, t.createdAt),
    index('ledger_entries_tenant_created_idx').on(t.tenantId, t.createdAt),
    index('ledger_entries_store_idx').on(t.storeId, t.createdAt),
    index('ledger_entries_employee_idx').on(t.employeeId, t.createdAt),
    uniqueIndex('ledger_entries_idempotency_key')
      .on(t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
    check(
      'ledger_entries_type',
      sql`${t.entryType} in ('accrual', 'redemption', 'refund', 'adjustment', 'expire', 'import_opening')`,
    ),
    check('ledger_entries_points_nonzero', sql`${t.points} <> 0`),
    check(
      'ledger_entries_balance_chain',
      sql`${t.balanceAfter} = ${t.balanceBefore} + ${t.points} and ${t.balanceBefore} >= 0 and ${t.balanceAfter} >= 0`,
    ),
    check(
      'ledger_entries_source',
      sql`${t.source} in ('cashier_panel', 'miniapp', 'website', 'admin_panel', 'import', 'system')`,
    ),
  ],
);

/* ------------------------------------------------------------------ */
/* Tier engine: monthly spend and point lots                           */
/* ------------------------------------------------------------------ */

/**
 * Monthly spend aggregate per member (tiered cashback, ADR 0006). One row
 * per member per calendar month ('YYYY-MM', network timezone). spendMinor
 * counts only the money-paid part of purchases (kopecks) — points spent
 * never earn points or move tiers. Maintained transactionally inside the
 * accrual that spends it.
 */
export const memberPeriodStats = pgTable(
  'member_period_stats',
  {
    memberId: uuid()
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    /** Calendar month, 'YYYY-MM'. */
    period: text().notNull(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** Money paid within the month, kopecks. */
    spendMinor: bigint({ mode: 'number' }).notNull().default(0),
    purchasesCount: integer().notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.period] }),
    index('member_period_stats_tenant_period_idx').on(t.tenantId, t.period),
    check(
      'member_period_stats_period_format',
      sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
    check('member_period_stats_spend_non_negative', sql`${t.spendMinor} >= 0`),
    check(
      'member_period_stats_count_non_negative',
      sql`${t.purchasesCount} >= 0`,
    ),
  ],
);

/**
 * Point lot — an expirable batch of points (ADR 0007). Accruals, positive
 * adjustments and imports create lots; redemptions and negative
 * adjustments consume them FIFO by expiresAt; the expiry sweeper writes
 * 'expire' ledger entries and empties overdue lots. Invariant:
 * accounts.balancePoints = Σ remainingPoints of active lots (verified by
 * reconciliation).
 */
export const pointLots = pgTable(
  'point_lots',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    accountId: uuid()
      .notNull()
      .references(() => accounts.id, { onDelete: 'restrict' }),
    /** Ledger entry that created the lot; NULL only for the backfill migration. */
    sourceEntryId: uuid().references(() => ledgerEntries.id, {
      onDelete: 'restrict',
    }),
    /** Calendar month the points were earned in, 'YYYY-MM'. */
    earnedPeriod: text().notNull(),
    /** End of the last month the points stay valid (earned month + 2). */
    expiresAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
    originalPoints: integer().notNull(),
    remainingPoints: integer().notNull(),
    status: text().notNull().default('active'),
    /** Ledger entry that burned the lot on expiry. */
    expiredEntryId: uuid().references(() => ledgerEntries.id, {
      onDelete: 'restrict',
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // FIFO allocation: oldest expiring lots first within an account.
    index('point_lots_account_fifo_idx')
      .on(t.accountId, t.expiresAt)
      .where(sql`remaining_points > 0 and status = 'active'`),
    // Expiry sweeper scan: overdue lots that still hold points.
    index('point_lots_expiry_idx')
      .on(t.expiresAt)
      .where(sql`remaining_points > 0 and status = 'active'`),
    uniqueIndex('point_lots_source_entry_key')
      .on(t.sourceEntryId)
      .where(sql`source_entry_id is not null`),
    check(
      'point_lots_period_format',
      sql`${t.earnedPeriod} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
    check(
      'point_lots_points',
      sql`${t.originalPoints} > 0 and ${t.remainingPoints} between 0 and ${t.originalPoints}`,
    ),
    check('point_lots_status', sql`${t.status} in ('active', 'expired')`),
    check(
      'point_lots_expired_entry',
      sql`(${t.status} = 'active' and ${t.expiredEntryId} is null) or (${t.status} = 'expired' and ${t.expiredEntryId} is not null and ${t.remainingPoints} = 0)`,
    ),
  ],
);

/* ------------------------------------------------------------------ */
/* Messenger identity binding                                          */
/* ------------------------------------------------------------------ */

/**
 * A member asks to bind their messenger account (from the Mini App, with
 * server-verified initData). Staff approves it in person — a phone number
 * alone must never grant access to an existing bonus profile.
 */
export const identityRequests = pgTable(
  'identity_requests',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    provider: text().notNull(),
    providerUserId: text().notNull(),
    /** For staff display only. */
    providerUsername: text(),
    /** Claimed loyalty phone. */
    phone: text().notNull(),
    status: text().notNull().default('pending'),
    /** Short code the member shows to staff to avoid mix-ups. */
    pairingCode: text().notNull(),
    /** Set on approval. */
    memberId: uuid().references(() => members.id, { onDelete: 'set null' }),
    reviewedBy: uuid().references(() => employees.id, { onDelete: 'set null' }),
    reviewNote: text(),
    createdAt: createdAt(),
    reviewedAt: timestamp({ withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('identity_requests_tenant_status_idx').on(
      t.tenantId,
      t.status,
      t.createdAt,
    ),
    uniqueIndex('identity_requests_pairing_key').on(t.pairingCode),
    check(
      'identity_requests_provider',
      sql`${t.provider} in ('telegram', 'max')`,
    ),
    check(
      'identity_requests_status',
      sql`${t.status} in ('pending', 'approved', 'rejected')`,
    ),
    check('identity_requests_phone_format', sql`${t.phone} ~ '^7[0-9]{10}$'`),
  ],
);

/* ------------------------------------------------------------------ */
/* Promotions                                                          */
/* ------------------------------------------------------------------ */

export const promotions = pgTable(
  'promotions',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    title: text().notNull(),
    description: text(),
    status: text().notNull().default('draft'),
    startsAt: timestamp({ withTimezone: true, mode: 'date' }),
    endsAt: timestamp({ withTimezone: true, mode: 'date' }),
    timezone: text().notNull().default('Europe/Moscow'),
    priority: integer().notNull().default(100),
    /** Stacking mode: none = exclusive, all = stacks with any promotion, selected = see promotion_combinations. */
    combinationMode: text().notNull().default('none'),
    /** Per-member and total usage limits. */
    limits: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Audience segments (e.g. birth-month, new members). */
    audience: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /**
     * Receipt-level trigger conditions (ADR 0023): product presence with a
     * per-item quantity threshold and purchase weekdays. Validated in
     * PromotionsService, consumed by both the accrual and discount engines.
     */
    conditions: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    version: integer().notNull().default(1),
    createdBy: uuid().references(() => employees.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('promotions_tenant_status_idx').on(t.tenantId, t.status),
    index('promotions_status_starts_idx').on(t.status, t.startsAt),
    check(
      'promotions_status',
      sql`${t.status} in ('draft', 'scheduled', 'active', 'suspended', 'finished', 'archived')`,
    ),
    check(
      'promotions_combination_mode',
      sql`${t.combinationMode} in ('none', 'all', 'selected')`,
    ),
    check(
      'promotions_period',
      sql`${t.startsAt} is null or ${t.endsAt} is null or ${t.endsAt} > ${t.startsAt}`,
    ),
  ],
);

/**
 * Partners of a `selected`-mode promotion: the promotions it may stack with.
 * Pairwise stacking still requires the other side to allow this promotion
 * too (both sides must allow, see ADR 0011).
 */
export const promotionCombinations = pgTable(
  'promotion_combinations',
  {
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, { onDelete: 'cascade' }),
    allowedPromotionId: uuid()
      .notNull()
      .references(() => promotions.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.promotionId, t.allowedPromotionId] }),
    index('promotion_combinations_allowed_idx').on(t.allowedPromotionId),
  ],
);

export const promotionStores = pgTable(
  'promotion_stores',
  {
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, { onDelete: 'cascade' }),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.promotionId, t.storeId] }),
    index('promotion_stores_store_idx').on(t.storeId),
  ],
);

export const promotionRules = pgTable(
  'promotion_rules',
  {
    id: id(),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, { onDelete: 'cascade' }),
    ruleType: text().notNull(),
    parameters: jsonb().notNull(),
  },
  (t) => [index('promotion_rules_promotion_idx').on(t.promotionId)],
);

export const promotionApplications = pgTable(
  'promotion_applications',
  {
    id: id(),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, { onDelete: 'restrict' }),
    /** Promotion version at the moment of application (historical truth). */
    promotionVersion: integer().notNull(),
    /** Ledger entry for accrual applications; null for discount-only ones. */
    ledgerEntryId: uuid().references(() => ledgerEntries.id, {
      onDelete: 'restrict',
    }),
    /** Receipt identity (e.g. the MoySklad document ref) deduping replays. */
    receiptKey: text(),
    memberId: uuid()
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    appliedAt: timestamp({ withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('promotion_applications_entry_idx').on(t.ledgerEntryId),
    index('promotion_applications_promotion_idx').on(t.promotionId, t.memberId),
    index('promotion_applications_member_idx').on(t.memberId),
    uniqueIndex('promotion_applications_receipt_key_idx')
      .on(t.promotionId, t.memberId, t.receiptKey)
      .where(sql`${t.receiptKey} is not null`),
  ],
);

/* ------------------------------------------------------------------ */
/* MoySklad catalog snapshot                                           */
/* ------------------------------------------------------------------ */

/**
 * Product snapshot pulled from MoySklad (ADR 0008). minPriceMinor mirrors
 * the "минимальная цена" field: a redemption basket may never discount a
 * line below it (the failure Teyca was known for).
 */
export const moyskladProducts = pgTable(
  'moysklad_products',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** MoySklad product UUID. */
    externalId: text().notNull(),
    name: text().notNull(),
    article: text(),
    /** Product folder (group) name from MoySklad; powers the РМК group panel. */
    groupName: text(),
    /** "Минимальная цена" from MoySklad, kopecks; NULL when not set. */
    minPriceMinor: bigint({ mode: 'number' }),
    /** First sale price of the product, kopecks; NULL when absent. */
    salePriceMinor: bigint({ mode: 'number' }),
    /** Hash of the source fields — lets the sync skip unchanged products. */
    dataHash: text().notNull(),
    /** Set when the product disappeared from MoySklad. */
    archivedAt: timestamp({ withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('moysklad_products_tenant_external_key').on(
      t.tenantId,
      t.externalId,
    ),
    index('moysklad_products_tenant_name_idx').on(t.tenantId, t.name),
    check(
      'moysklad_products_prices_non_negative',
      sql`(${t.minPriceMinor} is null or ${t.minPriceMinor} >= 0) and (${t.salePriceMinor} is null or ${t.salePriceMinor} >= 0)`,
    ),
  ],
);

/* ------------------------------------------------------------------ */
/* Cross-cutting services                                              */
/* ------------------------------------------------------------------ */

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: id(),
    tenantId: uuid().references(() => tenants.id, { onDelete: 'restrict' }),
    actorType: text().notNull(),
    actorId: uuid(),
    action: text().notNull(),
    entityType: text(),
    entityId: uuid(),
    details: jsonb(),
    eventKey: text(),
    ip: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_logs_tenant_created_idx').on(t.tenantId, t.createdAt),
    index('audit_logs_entity_idx').on(t.entityType, t.entityId),
    index('audit_logs_entity_created_idx').on(
      t.entityType,
      t.entityId,
      t.createdAt,
    ),
    uniqueIndex('audit_logs_event_key_key')
      .on(t.eventKey)
      .where(sql`${t.eventKey} is not null`),
    check(
      'audit_logs_actor_type',
      sql`${t.actorType} in ('employee', 'system', 'member')`,
    ),
  ],
);

export const importBatches = pgTable(
  'import_batches',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    source: text().notNull(),
    fileName: text(),
    dryRun: boolean().notNull().default(true),
    status: text().notNull().default('pending'),
    stats: jsonb(),
    createdBy: uuid().references(() => employees.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    completedAt: timestamp({ withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('import_batches_tenant_idx').on(t.tenantId, t.createdAt),
    check('import_batches_source', sql`${t.source} in ('teyca', 'moysklad')`),
    check(
      'import_batches_status',
      sql`${t.status} in ('pending', 'processing', 'completed', 'failed')`,
    ),
  ],
);

export const importedRecords = pgTable(
  'imported_records',
  {
    id: id(),
    batchId: uuid()
      .notNull()
      .references(() => importBatches.id, { onDelete: 'cascade' }),
    rowIndex: integer().notNull(),
    raw: jsonb().notNull(),
    outcome: text().notNull(),
    message: text(),
    memberId: uuid().references(() => members.id, { onDelete: 'set null' }),
    openingEntryId: uuid().references(() => ledgerEntries.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
  },
  (t) => [
    index('imported_records_batch_idx').on(t.batchId, t.rowIndex),
    check(
      'imported_records_outcome',
      sql`${t.outcome} in ('imported', 'skipped', 'error')`,
    ),
  ],
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: id(),
    eventType: text().notNull(),
    payload: jsonb().notNull(),
    dedupeKey: text(),
    status: text().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    lastError: text(),
    sentAt: timestamp({ withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('outbox_events_status_next_idx').on(t.status, t.nextAttemptAt),
    uniqueIndex('outbox_events_dedupe_active_key')
      .on(t.dedupeKey)
      .where(
        sql`${t.dedupeKey} is not null and ${t.status} in ('pending', 'processing', 'failed')`,
      ),
    check(
      'outbox_events_status',
      sql`${t.status} in ('pending', 'processing', 'sent', 'failed')`,
    ),
  ],
);

/**
 * Immutable archive of points.* domain events (ADR 0015): the outbox worker
 * copies each ledger event here before the outbox row is cleaned up, so the
 * history survives for future analytics and notifications.
 */
export const domainEvents = pgTable(
  'domain_events',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    eventType: text().notNull(),
    payload: jsonb().notNull(),
    ledgerEntryId: uuid().references(() => ledgerEntries.id, {
      onDelete: 'restrict',
    }),
    occurredAt: timestamp({ withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('domain_events_tenant_occurred_idx').on(t.tenantId, t.occurredAt),
    index('domain_events_type_idx').on(t.eventType),
    check('domain_events_type', sql`${t.eventType} like 'points.%'`),
  ],
);

/**
 * Results of scheduled self-checks (nightly ledger reconciliation etc.):
 * the latest row per tenant/kind is surfaced in the cutover readiness
 * report so drift is noticed without grepping logs.
 */
export const systemChecks = pgTable(
  'system_checks',
  {
    id: id(),
    kind: text().notNull(),
    tenantId: uuid().references(() => tenants.id, { onDelete: 'cascade' }),
    ok: boolean().notNull(),
    details: jsonb().notNull(),
    ranAt: timestamp({ withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => [index('system_checks_kind_ran_idx').on(t.kind, t.ranAt)],
);

export const systemSettings = pgTable('system_settings', {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  description: text(),
  updatedAt: updatedAt(),
});

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    key: text().primaryKey(),
    requestHash: text().notNull(),
    responseStatus: integer(),
    responseBody: jsonb(),
    createdAt: createdAt(),
    expiresAt: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [index('idempotency_keys_expires_idx').on(t.expiresAt)],
);

/**
 * POS retailstore UUID → our store row. The MoySklad register sends the
 * retailstore id in every LoyaltyAPI call; the first resolution costs a
 * MoySklad API roundtrip (retailstore.store → warehouse), and every later
 * one must come from here — otherwise a MoySklad API block/outage breaks
 * store resolution for ALL registers (2026-12-27: error 1061 → «Точка
 * продаж не найдена» на кассах). One warehouse may serve several
 * retailstores, hence a mapping table rather than a column on stores.
 */
export const moyskladRetailStores = pgTable(
  'moysklad_retail_stores',
  {
    id: id(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    /** MoySklad retailstore (точка продаж) UUID, as the POS sends it. */
    retailStoreMsId: text().notNull(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: 'cascade' }),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('moysklad_retail_stores_tenant_ms_unique').on(
      t.tenantId,
      t.retailStoreMsId,
    ),
    index('moysklad_retail_stores_store_idx').on(t.storeId),
  ],
);
