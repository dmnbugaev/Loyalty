/**
 * Networks where the MoySklad POS works through our Loyalty API 1.0
 * solution (LOYALTY_API_TENANTS = comma-separated slugs). For those the
 * legacy intake — webhook/poller accruals, redemption patches and return
 * compensations — must stay silent, or every receipt would be counted
 * twice (the POS now finalizes sales with us directly). Counterparty
 * intake stays: it feeds the buyer search.
 */
export function loyaltyApiTenants(): Set<string> | null {
  const raw = process.env.LOYALTY_API_TENANTS?.trim();
  if (!raw) return null;
  return new Set(
    raw
      .split(",")
      .map((slug) => slug.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isLoyaltyApiTenant(slug: string): boolean {
  return loyaltyApiTenants()?.has(slug.toLowerCase()) ?? false;
}

/**
 * MoySklad store uuids whose receipts must not accrue through the legacy
 * intake (webhook dispatch, poller, outbox retries): these points already
 * finalize through the Loyalty API 1.0 POS flow. The cutover is done
 * store-by-store while LOYALTY_API_TENANTS is set tenant-wide, so when this
 * list is non-empty the tenant stays on legacy intake EXCEPT these stores
 * (2026-12-18: prohook was cut over tenant-wide and every point but one
 * still runs the old POS — the whole network silently stopped accruing
 * until the outbox retry backlog drained and masked it for a few hours).
 * Comma-separated uuids; empty = the tenant-wide skip applies unchanged.
 */
export function loyaltyApiIntakeExcludedStores(): Set<string> {
  const raw = process.env.LOYALTY_API_INTAKE_EXCLUDE_MS_STORE_IDS?.trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((uuid) => uuid.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** True when the tenant-wide intake skip must NOT swallow this tenant: a
 * partial cutover means the legacy intake is still the accrual path for
 * every store except the excluded ones. */
export function isPartiallyCutOverTenant(slug: string): boolean {
  return isLoyaltyApiTenant(slug) && loyaltyApiIntakeExcludedStores().size > 0;
}

/**
 * Kill switch: networks with the whole program temporarily off
 * (LOYALTY_DISABLED_TENANTS, comma-separated slugs). For those the POS flow
 * is pass-through: recalc returns no discounts and no redemption, finalize
 * still records the purchase (monthly-spend stats keep counting for the
 * resume) but earns and burns nothing. Returns keep compensating past
 * accruals, so balances stay consistent for the re-enable. 2026-12-30:
 * prohook paused by owner request.
 */
export function isLoyaltyDisabledTenant(slug: string): boolean {
  const raw = process.env.LOYALTY_DISABLED_TENANTS?.trim();
  if (!raw) return false;
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(slug.toLowerCase());
}
