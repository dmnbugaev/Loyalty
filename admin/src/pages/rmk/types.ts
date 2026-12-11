/**
 * Shared РМК shapes — mirror the ops API contracts used by the cashier
 * workstation. Kept in one place so the page and the panel components
 * agree on the payload types.
 */

export interface Store {
  id: string;
  name: string;
  city: string;
  status: string;
}

export interface Card {
  member: {
    id: string;
    phone: string;
    lastName: string | null;
    firstName: string | null;
    middleName: string | null;
    status: string;
  };
  account: { id: string; balancePoints: number; status: string };
  identities: { provider: string }[];
}

export interface Progress {
  tier: { name: string } | null;
  cashback: { percent: number } | null;
}

export interface Product {
  id: string;
  name: string;
  groupName: string | null;
  minPriceMinor: number | null;
  salePriceMinor: number | null;
}

export interface BasketLine {
  productId: string;
  name: string;
  unitPriceMinor: number;
  qty: number;
}

export interface Purchase {
  id: string;
  purchasedAt: string;
  storeName: string;
  externalRef: string | null;
  amountMinor: number;
  accruedPoints: number;
  spentPoints: number;
  refundedAmountMinor: number;
  refundedPoints: number;
  refundableAmountMinor: number;
  refundablePoints: number;
  basket: { productId: string; qty: number; unitPriceMinor: number }[] | null;
  returnedQty: Record<string, number>;
}

/** Server-side accrual preview: promotions and the tiered percent as they
 * will actually apply at commit (the old client-side estimate ignored
 * promotions and showed the pre-purchase tier percent). */
export interface AccrualPreview {
  source: 'promotion' | 'rule';
  points: number;
  ruleType: string;
  capped: boolean;
  promotions: {
    promotionId: string;
    title: string;
    percent: number;
    points: number;
  }[];
  percent: number | null;
}

export function clientName(card: Card | null): string {
  if (!card) return '';
  return (
    [card.member.lastName, card.member.firstName].filter(Boolean).join(' ') ||
    'Без имени'
  );
}
