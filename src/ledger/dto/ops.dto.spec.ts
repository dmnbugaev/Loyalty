import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { describe, expect, it } from "vitest";
import { AdjustDto } from "./ops.dto.js";

const MEMBER_ID = "018f3c2e-7a1b-7c3d-8e4f-5a6b7c8d9e0f";

function dto(extra: Record<string, unknown> = {}) {
  return plainToInstance(AdjustDto, {
    memberId: MEMBER_ID,
    points: 200,
    reason: "Reconciliation correction",
    ...extra,
  });
}

describe("AdjustDto idempotencyKey", () => {
  it("accepts a payload without idempotencyKey (backward compatible)", async () => {
    expect(await validate(dto())).toHaveLength(0);
  });

  it("accepts a valid idempotencyKey", async () => {
    expect(
      await validate(
        dto({ idempotencyKey: "reconcile-ms:bunker:m-2:200" }),
      ),
    ).toHaveLength(0);
  });

  it("rejects keys shorter than 8 chars (same contract as accruals)", async () => {
    const errors = await validate(dto({ idempotencyKey: "short" }));
    expect(errors.some((error) => error.property === "idempotencyKey")).toBe(
      true,
    );
  });

  it("rejects keys longer than 128 chars", async () => {
    const errors = await validate(dto({ idempotencyKey: "k".repeat(129) }));
    expect(errors.some((error) => error.property === "idempotencyKey")).toBe(
      true,
    );
  });
});
