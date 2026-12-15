export interface LateFeeTier {
  afterDays: number;
  feePct: number;
}

export const DEFAULT_LATE_FEE_TIERS: LateFeeTier[] = [
  { afterDays: 3, feePct: 2 },
  { afterDays: 7, feePct: 5 },
  { afterDays: 14, feePct: 10 },
];

export interface InvoiceValuationInput {
  principalUsd: number;
  dueDateIso: string;
  tiers: LateFeeTier[];
  goodFaithDepositPct: number;
  depositLocked: boolean;
  /** Actual verified on-chain USDC collateral remaining in escrow (after any prior late-fee releases). */
  verifiedRemainingEscrowUsdc?: number;
  status: "pending" | "settled";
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
  lateFeeUsd: number;
  depositUsd: number;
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
  const now = input.status === "settled" && input.settledAtIso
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

  const lateFeeUsd = Number(((input.principalUsd * appliedLateFeePct) / 100).toFixed(2));
  const theoreticalDepositUsd = Number(
    ((input.principalUsd * input.goodFaithDepositPct) / 100).toFixed(2)
  );
  const depositUsd = input.depositLocked
    ? typeof input.verifiedRemainingEscrowUsdc === "number" &&
      Number.isFinite(input.verifiedRemainingEscrowUsdc)
      ? Number(Math.max(0, input.verifiedRemainingEscrowUsdc).toFixed(2))
      : theoreticalDepositUsd
    : 0;
  const grossTotalUsd = Number((input.principalUsd + lateFeeUsd).toFixed(2));
  const netDueUsd = Number(Math.max(0, grossTotalUsd - depositUsd).toFixed(2));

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
    lateFeeUsd,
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
