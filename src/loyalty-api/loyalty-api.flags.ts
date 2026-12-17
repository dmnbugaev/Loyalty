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
