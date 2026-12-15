import { fetchFiatAndTokenPrices } from "./coingecko";
import {
  broadcastSignedEscrowTx,
  buildSignedLateFeeUsdcTx,
  confirmSubmittedEscrowTx,
  getEscrowBalancesStrict,
} from "./escrow-vault";
import { computeInvoiceValuation } from "./late-fee";
import {
  executeRecoverableEscrowPayout,
  reconcilePendingPayoutsForInvoice,
} from "./payout-service";
import {
  getConfirmedLedgerBaseUnits,
  isDisputePauseActive,
  listInvoicesFromCloud,
  recordLateFeeRelease,
  type StoredInvoice,
} from "./store";

export async function evaluateInvoiceLateFeeRelease(inv: StoredInvoice): Promise<{
  actionTaken:
    | "released_onchain"
    | "recorded_delay"
    | "not_due"
    | "already_released"
    | "paused_dispute"
    | "awaiting_delivery"
    | "locked";
  txSig?: string;
  releasedUsdc?: number;
  message: string;
}> {
  // Always reconcile any pending/unresolved payout (refund, settlement release, or late-fee) first!
  const reconciled = await reconcilePendingPayoutsForInvoice({ invoice: inv });
  const pendingOrApplied = reconciled.find(
    (r) => r.status === "outcome_unknown" || r.status === "confirmed" || r.status === "locked"
  );
  if (pendingOrApplied) {
    return {
      actionTaken: pendingOrApplied.status === "confirmed" ? "released_onchain" : "locked",
      txSig: pendingOrApplied.txSig,
      releasedUsdc: pendingOrApplied.attempt?.amountUsdc,
      message: pendingOrApplied.message,
    };
  }

  if (inv.status !== "pending") {
    return {
      actionTaken: "already_released",
      message: `Invoice status is ${inv.status}; skipping late-fee evaluation.`,
    };
  }

  if (isDisputePauseActive(inv)) {
    return {
      actionTaken: "paused_dispute",
      message: `Late-fee auto-release is paused until ${inv.disputeExpiresAtIso ?? "resolution"} due to client dispute: ${inv.disputeReason || "Under review"}.`,
    };
  }

  if (!inv.workDelivered) {
    return {
      actionTaken: "awaiting_delivery",
      message:
        "Auto-release paused — freelancer must mark the deliverable as Delivered before overdue late fees can be released from escrow.",
    };
  }

  const prices = await fetchFiatAndTokenPrices(inv.freelancerCurrency);
  const { confirmedDepositBaseUnits, confirmedLateFeePaidBaseUnits } =
    getConfirmedLedgerBaseUnits(inv);

  const val = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    confirmedDepositBaseUnits: inv.depositLocked ? confirmedDepositBaseUnits : 0,
    confirmedLateFeePaidBaseUnits,
    status: "pending",
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
  });

  if (!val.isOverdue || val.accruedLateFeeBaseUnits <= 0) {
    return {
      actionTaken: "not_due",
      message: "Invoice has not crossed a late-fee tier yet.",
    };
  }

  if (val.unpaidLateFeeBaseUnits <= 10_000) {
    return {
      actionTaken: "already_released",
      message: `Current late-fee tier ($${val.lateFeeUsd.toFixed(2)}) has already been released.`,
    };
  }

  const balances = await getEscrowBalancesStrict(inv.escrowVault.publicKey);
  if (balances.usdc > 0.01 && balances.sol >= 0.0002) {
    const operationId = `latefee:${inv.id}:tier${val.appliedLateFeePct}`;
    const res = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId,
      kind: "late_fee_release",
      meta: {
        daysLate: val.daysLate,
        accruedLateFeeUsd: val.lateFeeUsd,
      },
      chain: {
        buildAndSign: (freshInv) =>
          buildSignedLateFeeUsdcTx({
            vault: freshInv.escrowVault,
            freelancerWallet: freshInv.freelancerWallet,
            amountBaseUnits: val.unpaidLateFeeBaseUnits,
            invoiceId: freshInv.id,
            daysLate: val.daysLate,
            delayVisibility: freshInv.delayVisibility,
          }),
        broadcast: broadcastSignedEscrowTx,
        confirm: (p) =>
          confirmSubmittedEscrowTx({
            txSig: p.txSig,
            lastValidBlockHeight: p.lastValidBlockHeight,
          }),
      },
    });

    if (res.status === "confirmed" || res.status === "already_applied") {
      return {
        actionTaken: "released_onchain",
        txSig: res.txSig,
        releasedUsdc: res.attempt?.amountUsdc,
        message: res.message,
      };
    }

    return {
      actionTaken: "locked",
      txSig: res.txSig,
      message: res.message,
    };
  }

  await recordLateFeeRelease(inv.id, {
    daysLate: val.daysLate,
    lateFeeUsd: val.lateFeeUsd,
    note:
      inv.delayVisibility === "public"
        ? `Overdue by ${val.daysLate}d (+$${val.lateFeeUsd.toFixed(2)} late fee). Public delay record active; awaiting USDC escrow deposit or full settlement.`
        : `Overdue by ${val.daysLate}d (+$${val.lateFeeUsd.toFixed(2)} late fee). Private delay record logged (hidden from public on-chain feed).`,
  });

  return {
    actionTaken: "recorded_delay",
    message: `Recorded ${inv.delayVisibility} delay (${val.daysLate}d late, +$${val.lateFeeUsd.toFixed(2)}).`,
  };
}

const g = globalThis as unknown as { __lateguardWorkerStarted?: boolean };

export function startAutoReleaseWorker() {
  if (g.__lateguardWorkerStarted) return;
  g.__lateguardWorkerStarted = true;

  setInterval(async () => {
    try {
      const invoices = await listInvoicesFromCloud();
      // Include pending refunds, settlement escrow releases, AND overdue late-fee invoices
      const needsWork = invoices.filter((i) => {
        const hasPendingPayout = (i.payoutLedger ?? []).some(
          (p) =>
            p.status === "pending_submit" ||
            p.status === "submitted" ||
            p.status === "outcome_unknown" ||
            (p.status === "confirmed" && !p.appliedToLedger)
        );
        if (hasPendingPayout || i.status === "refund_pending" || i.status === "settlement_pending_escrow") {
          return true;
        }
        return i.status === "pending" && i.workDelivered && !isDisputePauseActive(i);
      });
      for (const inv of needsWork) {
        await evaluateInvoiceLateFeeRelease(inv).catch(() => {});
      }
    } catch {
      // Non-fatal background tick
    }
  }, 60_000);
}
