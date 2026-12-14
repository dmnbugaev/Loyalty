import { ConflictException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import {
  assertAdjustmentReplay,
  type AdjustInput,
  type LedgerEntryRow,
} from "./ledger.service.js";

const TENANT_ID = "018f3c2e-0000-7000-8000-000000000001";
const ACCOUNT_ID = "018f3c2e-7a1b-7c3d-8e4f-5a6b7c8d9e1a";

const input: AdjustInput = {
  tenantId: TENANT_ID,
  accountId: ACCOUNT_ID,
  employeeId: "emp-1",
  points: 200,
  reason: "Reconciliation correction",
  idempotencyKey: "reconcile-ms:bunker:m-2:200:abcdef012345",
};

function existingRow(overrides: Partial<LedgerEntryRow> = {}): LedgerEntryRow {
  return {
    id: "entry-1",
    tenantId: TENANT_ID,
    accountId: ACCOUNT_ID,
    entryType: "adjustment",
    points: 200,
    balanceBefore: 100,
    balanceAfter: 300,
    storeId: null,
    employeeId: "emp-1",
    source: "admin_panel",
    purchaseId: null,
    redemptionRequestId: null,
    relatedEntryId: null,
    reason: "Reconciliation correction",
    ruleSnapshot: null,
    idempotencyKey: input.idempotencyKey ?? null,
    createdAt: new Date("2026-12-14T09:00:00.000Z"),
    ...overrides,
  } as LedgerEntryRow;
}

describe("assertAdjustmentReplay", () => {
  it("accepts an entry that matches the requested correction", () => {
    expect(() => assertAdjustmentReplay(existingRow(), input)).not.toThrow();
  });

  it.each([
    ["entryType", { entryType: "accrual" }],
    ["tenantId", { tenantId: "018f3c2e-0000-7000-8000-000000000099" }],
    ["accountId", { accountId: "018f3c2e-7a1b-7c3d-8e4f-5a6b7c8d9e9f" }],
    ["points", { points: -200 }],
    ["reason", { reason: "A different reason" }],
  ])(
    "rejects a same-key entry with a different %s",
    (_field, overrides) => {
      expect(() =>
        assertAdjustmentReplay(existingRow(overrides), input),
      ).toThrow(ConflictException);
    },
  );

  it("rejects when the requested reason is missing from the entry", () => {
    expect(() =>
      assertAdjustmentReplay(existingRow({ reason: null }), input),
    ).toThrow(ConflictException);
  });
});
