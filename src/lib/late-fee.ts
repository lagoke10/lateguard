export interface LateFeeTier {
  afterDays: number;
  feePct: number;
}

export const DEFAULT_LATE_FEE_TIERS: LateFeeTier[] = [
  { afterDays: 3, feePct: 2 },
  { afterDays: 7, feePct: 5 },
  { afterDays: 14, feePct: 10 },
];

export const USDC_BASE_UNITS_PER_USD = 1_000_000;

export function usdToUsdcBaseUnits(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * USDC_BASE_UNITS_PER_USD);
}

export function usdcBaseUnitsToUsd(baseUnits: number): number {
  if (!Number.isFinite(baseUnits) || baseUnits <= 0) return 0;
  return Number((baseUnits / USDC_BASE_UNITS_PER_USD).toFixed(2));
}

export interface InvoiceValuationInput {
  principalUsd: number;
  dueDateIso: string;
  tiers: LateFeeTier[];
  goodFaithDepositPct: number;
  depositLocked: boolean;
  /** Confirmed on-chain USDC deposit received in escrow (integer 6-decimal base units). */
  confirmedDepositBaseUnits?: number;
  /** Confirmed late-fee USDC already released from escrow to the freelancer (integer 6-decimal base units). */
  confirmedLateFeePaidBaseUnits?: number;
  status: "pending" | "refund_pending" | "settlement_pending_escrow" | "settled" | "cancelled";
  settledAtIso?: string;
  liveFxRate: number; // 1 USD -> X local fiat
  dueDateFxRate?: number; // 1 USD -> X local fiat on due date
  nowMs?: number;
}

export interface InvoiceValuation {
  daysLate: number; // > 0 when overdue, <= 0 when on-time / upcoming
  daysUntilDue: number;
  isOverdue: boolean;
  appliedLateFeePct: number;
  // Exact integer USDC base-unit accounting (6 decimals)
  principalBaseUnits: number;
  accruedLateFeeBaseUnits: number;
  lateFeePaidBaseUnits: number;
  unpaidLateFeeBaseUnits: number;
  confirmedDepositBaseUnits: number;
  remainingEscrowBaseUnits: number;
  grossTotalBaseUnits: number;
  netDueBaseUnits: number;
  // Display USD figures derived directly from integer base units
  lateFeeUsd: number;
  lateFeePaidUsd: number;
  unpaidLateFeeUsd: number;
  depositUsd: number; // Remaining escrow collateral applied at settlement
  grossTotalUsd: number;
  netDueUsd: number;
  principalLocal: number;
  lateFeeLocal: number;
  netDueLocal: number;
  fxDriftPct: number; // positive means local currency weakened (cost more local currency per USD)
  fxDelayCostLocal: number;
  nextTierLabel: string | null;
  reliabilityBadge: "FAST_PAYER" | "ON_TRACK" | "OVERDUE_GRACE" | "OVERDUE_ESCALATED" | "SETTLED_LATE";
}

export function computeInvoiceValuation(input: InvoiceValuationInput): InvoiceValuation {
  const now =
    input.status === "settled" && input.settledAtIso
      ? new Date(input.settledAtIso).getTime()
      : (input.nowMs ?? Date.now());
  const dueMs = new Date(input.dueDateIso).getTime();
  const diffDays = (now - dueMs) / (1000 * 60 * 60 * 24);

  const daysLate = diffDays > 0 ? Math.floor(diffDays) : 0;
  const daysUntilDue = diffDays < 0 ? Math.ceil(-diffDays) : 0;
  const isOverdue = daysLate > 0;

  const sortedTiers = [...input.tiers].sort((a, b) => a.afterDays - b.afterDays);
  let appliedLateFeePct = 0;
  let nextTierLabel: string | null = null;

  for (const tier of sortedTiers) {
    if (daysLate >= tier.afterDays) {
      appliedLateFeePct = tier.feePct;
    } else if (!nextTierLabel) {
      const remaining = tier.afterDays - daysLate;
      nextTierLabel = `+${tier.feePct}% fee activates in ${remaining}d (Day ${tier.afterDays})`;
    }
  }

  // Exact integer base-unit accounting — apply each credit ONCE:
  // 1. lateFeePaidBaseUnits (already delivered from escrow to freelancer)
  // 2. remainingEscrowBaseUnits (remaining collateral released from escrow at settlement)
  const principalBaseUnits = usdToUsdcBaseUnits(input.principalUsd);
  const accruedLateFeeBaseUnits = Math.round((principalBaseUnits * appliedLateFeePct) / 100);
  const grossTotalBaseUnits = principalBaseUnits + accruedLateFeeBaseUnits;

  const theoreticalDepositBaseUnits = Math.round(
    (principalBaseUnits * input.goodFaithDepositPct) / 100
  );
  const confirmedDepositBaseUnits =
    typeof input.confirmedDepositBaseUnits === "number" &&
    Number.isFinite(input.confirmedDepositBaseUnits)
      ? Math.max(0, Math.round(input.confirmedDepositBaseUnits))
      : input.depositLocked
        ? theoreticalDepositBaseUnits
        : 0;

  const lateFeePaidBaseUnits =
    typeof input.confirmedLateFeePaidBaseUnits === "number" &&
    Number.isFinite(input.confirmedLateFeePaidBaseUnits)
      ? Math.max(0, Math.round(input.confirmedLateFeePaidBaseUnits))
      : 0;

  const unpaidLateFeeBaseUnits = Math.max(0, accruedLateFeeBaseUnits - lateFeePaidBaseUnits);
  const remainingEscrowBaseUnits = Math.max(0, confirmedDepositBaseUnits - lateFeePaidBaseUnits);

  // Client owes gross total minus (1) late fees already paid to freelancer minus (2) remaining escrow released at settlement.
  const netDueBaseUnits = Math.max(
    0,
    grossTotalBaseUnits - lateFeePaidBaseUnits - remainingEscrowBaseUnits
  );

  const lateFeeUsd = usdcBaseUnitsToUsd(accruedLateFeeBaseUnits);
  const lateFeePaidUsd = usdcBaseUnitsToUsd(lateFeePaidBaseUnits);
  const unpaidLateFeeUsd = usdcBaseUnitsToUsd(unpaidLateFeeBaseUnits);
  const depositUsd = usdcBaseUnitsToUsd(remainingEscrowBaseUnits);
  const grossTotalUsd = usdcBaseUnitsToUsd(grossTotalBaseUnits);
  const netDueUsd = usdcBaseUnitsToUsd(netDueBaseUnits);

  const rate = input.liveFxRate > 0 ? input.liveFxRate : 1;
  const dueRate = input.dueDateFxRate && input.dueDateFxRate > 0 ? input.dueDateFxRate : rate;
  const fxDriftPct = dueRate > 0 ? Number((((rate - dueRate) / dueRate) * 100).toFixed(2)) : 0;
  const fxDelayCostLocal = isOverdue
    ? Number((Math.abs(rate - dueRate) * input.principalUsd).toFixed(2))
    : 0;

  let reliabilityBadge: InvoiceValuation["reliabilityBadge"] = "ON_TRACK";
  if (input.status === "settled") {
    reliabilityBadge = daysLate <= 0 ? "FAST_PAYER" : "SETTLED_LATE";
  } else if (appliedLateFeePct > 0) {
    reliabilityBadge = "OVERDUE_ESCALATED";
  } else if (isOverdue) {
    reliabilityBadge = "OVERDUE_GRACE";
  }

  return {
    daysLate,
    daysUntilDue,
    isOverdue,
    appliedLateFeePct,
    principalBaseUnits,
    accruedLateFeeBaseUnits,
    lateFeePaidBaseUnits,
    unpaidLateFeeBaseUnits,
    confirmedDepositBaseUnits,
    remainingEscrowBaseUnits,
    grossTotalBaseUnits,
    netDueBaseUnits,
    lateFeeUsd,
    lateFeePaidUsd,
    unpaidLateFeeUsd,
    depositUsd,
    grossTotalUsd,
    netDueUsd,
    principalLocal: Number((input.principalUsd * rate).toFixed(2)),
    lateFeeLocal: Number((lateFeeUsd * rate).toFixed(2)),
    netDueLocal: Number((netDueUsd * rate).toFixed(2)),
    fxDriftPct,
    fxDelayCostLocal,
    nextTierLabel,
    reliabilityBadge,
  };
}
