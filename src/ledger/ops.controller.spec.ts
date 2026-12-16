import { describe, expect, it, vi } from "vitest";
import type { AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import type { AuditService } from "../audit/audit.service.js";
import type { EmployeesService } from "../employees/employees.service.js";
import type { MoyskladCatalogService } from "../imports/moysklad-catalog.service.js";
import type { MemberRegistrationsService } from "../members/member-registrations.service.js";
import type { MembersService } from "../members/members.service.js";
import type { RateLimitService } from "../auth/rate-limit.service.js";
import type { VerificationService } from "../verification/verification.service.js";
import type { LedgerService } from "./ledger.service.js";
import { OpsController } from "./ops.controller.js";
import type { TierProgressService } from "./tier-progress.service.js";

const TENANT_ID = "018f3c2e-0000-7000-8000-000000000001";
const MEMBER_ID = "018f3c2e-7a1b-7c3d-8e4f-5a6b7c8d9e0f";
const ACCOUNT_ID = "018f3c2e-7a1b-7c3d-8e4f-5a6b7c8d9e1a";

const actor: AuthenticatedEmployee = {
  id: "emp-1",
  login: "admin",
  fullName: "Admin",
  role: "tenant_admin",
  tenantId: TENANT_ID,
};

function makeController() {
  const ledger = { adjust: vi.fn() };
  const membersService = {
    findById: vi.fn().mockResolvedValue({
      member: { id: MEMBER_ID, tenantId: TENANT_ID },
      account: { id: ACCOUNT_ID },
    }),
  };
  const audit = { record: vi.fn() };
  const controller = new OpsController(
    ledger as unknown as LedgerService,
    membersService as unknown as MembersService,
    {} as unknown as MemberRegistrationsService,
    {} as unknown as EmployeesService,
    audit as unknown as AuditService,
    {} as unknown as VerificationService,
    {} as unknown as MoyskladCatalogService,
    {} as unknown as TierProgressService,
    {} as unknown as RateLimitService,
  );
  return { controller, ledger, audit };
}

const entry = { id: "entry-1", points: 200 };

describe("OpsController.adjust idempotency", () => {
  it("forwards idempotencyKey to the ledger and audits a fresh entry", async () => {
    const { controller, ledger, audit } = makeController();
    ledger.adjust.mockResolvedValue({ entry, replay: false });

    const result = await controller.adjust(
      {
        memberId: MEMBER_ID,
        points: 200,
        reason: "Reconciliation correction",
        idempotencyKey: "reconcile-ms:bunker:m-2:200",
      },
      actor,
    );

    expect(ledger.adjust).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT_ID,
        tenantId: TENANT_ID,
        points: 200,
        idempotencyKey: "reconcile-ms:bunker:m-2:200",
      }),
    );
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(result).toEqual(entry);
  });

  it("passes null when no key is given (backward compatible)", async () => {
    const { controller, ledger } = makeController();
    ledger.adjust.mockResolvedValue({ entry, replay: false });

    await controller.adjust(
      { memberId: MEMBER_ID, points: 200, reason: "Reconciliation correction" },
      actor,
    );

    expect(ledger.adjust).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: null }),
    );
  });

  it("skips the audit record on an idempotent replay", async () => {
    const { controller, ledger, audit } = makeController();
    ledger.adjust.mockResolvedValue({ entry, replay: true });

    const result = await controller.adjust(
      {
        memberId: MEMBER_ID,
        points: 200,
        reason: "Reconciliation correction",
        idempotencyKey: "reconcile-ms:bunker:m-2:200",
      },
      actor,
    );

    expect(audit.record).not.toHaveBeenCalled();
    expect(result).toEqual(entry);
  });
});
