import { fetchFiatAndTokenPrices } from "./coingecko";
import {
  broadcastSignedEscrowTx,
  buildSignedLateFeeUsdcTx,
  buildSignedRefundTx,
  buildSignedSettlementReleaseTx,
  confirmSubmittedEscrowTx,
  getEscrowBalancesStrict,
} from "./escrow-vault";
import { computeInvoiceValuation } from "./late-fee";
import {
  executeRecoverableEscrowPayout,
  reconcilePendingPayoutsForInvoice,
  type PayoutChainAdapter,
  type PayoutStorageAdapter,
} from "./payout-service";
import {
  cancelInvoiceAndRecordRefund,
  getConfirmedLedgerBaseUnits,
  isDisputePauseActive,
  listInvoicesFromCloud,
  recordLateFeeRelease,
  saveInvoiceToCloud,
  type StoredInvoice,
} from "./store";

export interface WorkerEvaluationDeps {
  storage?: PayoutStorageAdapter;
  getBalances?: (escrowPubkey: string) => Promise<{ usdc: number; sol: number }>;
  settlementChain?: PayoutChainAdapter;
  refundChain?: PayoutChainAdapter;
  confirm?: PayoutChainAdapter["confirm"];
}

export async function evaluateInvoiceLateFeeRelease(
  inv: StoredInvoice,
  deps?: WorkerEvaluationDeps
): Promise<{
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
  const getBalances = deps?.getBalances ?? getEscrowBalancesStrict;

  // 1. Always reconcile any existing pending/unresolved payout (refund, settlement release, or late-fee) first!
  const reconciled = await reconcilePendingPayoutsForInvoice({
    invoice: inv,
    storage: deps?.storage,
    confirm: deps?.confirm,
  });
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

  // 2. Recover invoices stuck in settlement_pending_escrow when no payout record existed yet
  //    (e.g. escrow balance read failed during settlement before a PayoutAttempt could be persisted).
  if (inv.status === "settlement_pending_escrow") {
    const balances = await getBalances(inv.escrowVault.publicKey);
    if (balances.usdc <= 0 && balances.sol <= 0.001) {
      const fresh = (await (deps?.storage ? deps.storage.loadInvoice(inv.id) : Promise.resolve(inv))) ?? inv;
      fresh.status = "settled";
      fresh.settledAtIso = fresh.settledAtIso ?? new Date().toISOString();
      if (deps?.storage) {
        await deps.storage.saveInvoice(fresh);
      } else {
        await saveInvoiceToCloud(fresh);
      }
      return {
        actionTaken: "released_onchain",
        message: "Escrow balance is already 0 — finalized settlement_pending_escrow to settled.",
      };
    }

    const res = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `settle-escrow:${inv.id}`,
      kind: "settlement_escrow_release",
      storage: deps?.storage,
      chain: deps?.settlementChain ?? {
        buildAndSign: (freshInv) =>
          buildSignedSettlementReleaseTx({
            vault: freshInv.escrowVault,
            freelancerWallet: freshInv.freelancerWallet,
            invoiceId: freshInv.id,
          }),
        broadcast: broadcastSignedEscrowTx,
        confirm: (p) =>
          confirmSubmittedEscrowTx({
            txSig: p.txSig,
            lastValidBlockHeight: p.lastValidBlockHeight,
          }),
      },
    });
    return {
      actionTaken: res.status === "confirmed" || res.status === "already_applied" ? "released_onchain" : "locked",
      txSig: res.txSig,
      releasedUsdc: res.attempt?.amountUsdc,
      message: res.message,
    };
  }

  // 3. Recover invoices stuck in refund_pending when no payout record existed yet
  if (inv.status === "refund_pending") {
    if (!inv.verifiedFundingWallet || inv.verifiedFundingWallet.length < 32) {
      return {
        actionTaken: "locked",
        message:
          "REFUND_BINDING_MISSING: Invoice is in refund_pending without a verified funding wallet; manual recovery required.",
      };
    }
    const balances = await getBalances(inv.escrowVault.publicKey);
    if (balances.usdc <= 0 && balances.sol <= 0.001) {
      if (deps?.storage) {
        const fresh = (await deps.storage.loadInvoice(inv.id)) ?? inv;
        fresh.status = "cancelled";
        fresh.cancelledAtIso = fresh.cancelledAtIso ?? new Date().toISOString();
        await deps.storage.saveInvoice(fresh);
      } else {
        await cancelInvoiceAndRecordRefund(inv.id);
      }
      return {
        actionTaken: "released_onchain",
        message: "Escrow balance is already 0 — finalized refund_pending to cancelled.",
      };
    }

    const res = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `cancel-refund:${inv.id}`,
      kind: "cancel_refund",
      storage: deps?.storage,
      chain: deps?.refundChain ?? {
        buildAndSign: (freshInv) =>
          buildSignedRefundTx({
            vault: freshInv.escrowVault,
            clientWallet: freshInv.verifiedFundingWallet!,
            invoiceId: freshInv.id,
          }),
        broadcast: broadcastSignedEscrowTx,
        confirm: (p) =>
          confirmSubmittedEscrowTx({
            txSig: p.txSig,
            lastValidBlockHeight: p.lastValidBlockHeight,
          }),
      },
    });
    return {
      actionTaken: res.status === "confirmed" || res.status === "already_applied" ? "released_onchain" : "locked",
      txSig: res.txSig,
      releasedUsdc: res.attempt?.amountUsdc,
      message: res.message,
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
