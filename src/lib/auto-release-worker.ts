import { fetchFiatAndTokenPrices } from "./coingecko";
import {
  confirmSubmittedEscrowTx,
  getEscrowBalancesStrict,
  releaseEscrowLateFeeSol,
  releaseEscrowLateFeeUsdc,
} from "./escrow-vault";
import { computeInvoiceValuation } from "./late-fee";
import {
  acquireInvoiceReleaseLock,
  isDisputePauseActive,
  listInvoicesFromCloud,
  loadInvoiceFromCloud,
  recordLateFeeRelease,
  recordPayoutAttempt,
  releaseInvoiceReleaseLock,
  type StoredInvoice,
} from "./store";

const SOL_MINT = "So11111111111111111111111111111111111111112";

export async function evaluateInvoiceLateFeeRelease(invInput: StoredInvoice): Promise<{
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
  releasedSol?: number;
  message: string;
}> {
  const lockToken = await acquireInvoiceReleaseLock(invInput.id, 45);
  if (!lockToken) {
    return {
      actionTaken: "locked",
      message: "Another late-fee evaluation is already in progress for this invoice.",
    };
  }

  try {
    // Re-read fresh state inside the lock so concurrent runs cannot double-release
    const inv = (await loadInvoiceFromCloud(invInput.id)) ?? invInput;

    if (inv.status === "settled" || inv.status === "cancelled") {
      return {
        actionTaken: "already_released",
        message: "Invoice is already settled or cancelled.",
      };
    }

    // Two-sided safeguard #1: Honor active 72h Dispute Pause (auto-resumes once expired!)
    if (isDisputePauseActive(inv)) {
      return {
        actionTaken: "paused_dispute",
        message: `Late-fee auto-release is paused until ${inv.disputeExpiresAtIso ?? "resolution"} due to client dispute: ${inv.disputeReason || "Under review"}.`,
      };
    }

    // Two-sided safeguard #2: Freelancer must mark the deliverable as delivered before late fees can be released!
    if (!inv.workDelivered) {
      return {
        actionTaken: "awaiting_delivery",
        message:
          "Auto-release paused — freelancer must mark the deliverable as Delivered before overdue late fees can be released from escrow.",
      };
    }

    const prices = await fetchFiatAndTokenPrices(inv.freelancerCurrency);
    const val = computeInvoiceValuation({
      principalUsd: inv.principalUsd,
      dueDateIso: inv.dueDateIso,
      tiers: inv.tiers,
      goodFaithDepositPct: inv.goodFaithDepositPct,
      depositLocked: inv.depositLocked,
      status: "pending",
      settledAtIso: inv.settledAtIso,
      liveFxRate: prices.usdToFiat,
    });

    if (!val.isOverdue || val.lateFeeUsd <= 0) {
      return {
        actionTaken: "not_due",
        message: "Invoice has not crossed a late-fee tier yet.",
      };
    }

    // Delta-based tiered late-fee calculation: only release the unpaid delta for the active tier
    const alreadyReleasedUsd =
      inv.lateFeeReleasedUsd ?? (inv.lateFeeReleased ? inv.lateFeeReleasedUsdc ?? 0 : 0);
    const remainingLateFeeUsd = Number((val.lateFeeUsd - alreadyReleasedUsd).toFixed(2));
    if (remainingLateFeeUsd <= 0.01) {
      return {
        actionTaken: "already_released",
        message: `Current late-fee tier ($${val.lateFeeUsd.toFixed(2)}) has already been released.`,
      };
    }

    // Reconcile any unresolved payout attempt before constructing a replacement transaction
    const unresolved = (inv.payoutLedger ?? []).find(
      (p) =>
        p.kind === "late_fee_release" &&
        (p.status === "submitted" || p.status === "outcome_unknown") &&
        p.txSig &&
        p.lastValidBlockHeight
    );
    if (unresolved && unresolved.txSig && unresolved.lastValidBlockHeight) {
      const check = await confirmSubmittedEscrowTx({
        txSig: unresolved.txSig,
        lastValidBlockHeight: unresolved.lastValidBlockHeight,
        maxPolls: 2,
        pollMs: 500,
      });
      await recordPayoutAttempt(inv.id, {
        ...unresolved,
        status: check.status,
        error: check.error,
        updatedAtIso: new Date().toISOString(),
      });
      if (check.status === "confirmed") {
        await recordLateFeeRelease(inv.id, {
          daysLate: 0,
          lateFeeUsd: (inv.lateFeeReleasedUsd ?? 0) + unresolved.amountUsdc,
          releasedUsdDelta: unresolved.amountUsdc,
          releasedUsdc: unresolved.amountUsdc,
          releaseTxSig: unresolved.txSig,
          note: `Reconciled confirmed USDC late-fee release (${unresolved.txSig.slice(0, 10)}...).`,
        });
        return {
          actionTaken: "released_onchain",
          txSig: unresolved.txSig,
          releasedUsdc: unresolved.amountUsdc,
          message: `Reconciled confirmed late-fee release (${unresolved.txSig.slice(0, 10)}...).`,
        };
      }
      if (check.status === "outcome_unknown") {
        return {
          actionTaken: "locked",
          txSig: unresolved.txSig,
          message: `Previous late-fee tx (${unresolved.txSig.slice(0, 10)}...) is still unresolved — waiting for confirmation/expiry before retrying.`,
        };
      }
    }

    const balances = await getEscrowBalancesStrict(inv.escrowVault.publicKey);

    // Preferred: Release exact USDC late-fee delta (zero SOL volatility mismatch!)
    if (balances.usdc > 0.01 && balances.sol >= 0.0002) {
      const attemptId = `latefee-${inv.id}-${val.appliedLateFeePct}-${Date.now()}`;
      const release = await releaseEscrowLateFeeUsdc({
        vault: inv.escrowVault,
        freelancerWallet: inv.freelancerWallet,
        lateFeeUsd: remainingLateFeeUsd,
        invoiceId: inv.id,
        daysLate: val.daysLate,
        delayVisibility: inv.delayVisibility,
      });

      await recordPayoutAttempt(inv.id, {
        id: attemptId,
        kind: "late_fee_release",
        status: release.status,
        txSig: release.txSig,
        blockhash: release.blockhash,
        lastValidBlockHeight: release.lastValidBlockHeight,
        amountUsdc: release.releasedUsdc,
        destinationWallet: inv.freelancerWallet,
        createdAtIso: new Date().toISOString(),
        updatedAtIso: new Date().toISOString(),
        error: release.error,
      });

      if (release.status !== "confirmed") {
        return {
          actionTaken: "locked",
          txSig: release.txSig,
          message:
            release.error ||
            `Submitted late-fee tx (${release.txSig.slice(0, 10)}...) is ${release.status}; awaiting reconciliation.`,
        };
      }

      await recordLateFeeRelease(inv.id, {
        daysLate: val.daysLate,
        lateFeeUsd: val.lateFeeUsd,
        releasedUsdDelta: release.releasedUsdc,
        releasedUsdc: release.releasedUsdc,
        releaseTxSig: release.txSig,
        note:
          inv.delayVisibility === "public"
            ? `Confirmed $${release.releasedUsdc.toFixed(2)} USDC late-fee delta from Escrow Vault to freelancer + anchored Public Solana Memo.`
            : `Confirmed $${release.releasedUsdc.toFixed(2)} USDC late-fee delta from Escrow Vault to freelancer (Private delay record — no public Memo).`,
      });

      return {
        actionTaken: "released_onchain",
        txSig: release.txSig,
        releasedUsdc: release.releasedUsdc,
        message: `Confirmed $${release.releasedUsdc.toFixed(2)} USDC late fee to freelancer on Solana (${release.txSig.slice(0, 10)}...).`,
      };
    }

    // Fallback: Release SOL if legacy SOL deposit was locked
    const solPriceUsd = prices.tokenUsdPrices[SOL_MINT] ?? 0;
    if (balances.sol > 0.001 && solPriceUsd > 0) {
      const release = await releaseEscrowLateFeeSol({
        vault: inv.escrowVault,
        freelancerWallet: inv.freelancerWallet,
        lateFeeUsd: remainingLateFeeUsd,
        solPriceUsd,
        invoiceId: inv.id,
        daysLate: val.daysLate,
        delayVisibility: inv.delayVisibility,
      });

      await recordLateFeeRelease(inv.id, {
        daysLate: val.daysLate,
        lateFeeUsd: val.lateFeeUsd,
        releasedUsdDelta: remainingLateFeeUsd,
        releasedSol: release.releasedSol,
        releaseTxSig: release.txSig,
        note:
          inv.delayVisibility === "public"
            ? `Auto-released ${release.releasedSol} SOL ($${remainingLateFeeUsd.toFixed(2)}) from Escrow Vault to freelancer + anchored Public Solana Memo.`
            : `Auto-released ${release.releasedSol} SOL ($${remainingLateFeeUsd.toFixed(2)}) from Escrow Vault to freelancer (Private delay record — no public Memo).`,
      });

      return {
        actionTaken: "released_onchain",
        txSig: release.txSig,
        releasedSol: release.releasedSol,
        message: `Released ${release.releasedSol} SOL late fee to freelancer on Solana (${release.txSig.slice(0, 10)}...).`,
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
      message: `Recorded ${inv.delayVisibility} delay (${val.daysLate}d late, +$${val.lateFeeUsd.toFixed(2)}). Lock a USDC Good-Faith Deposit in the Escrow Vault to enable automatic on-chain late-fee payout.`,
    };
  } finally {
    await releaseInvoiceReleaseLock(invInput.id, lockToken);
  }
}

const g = globalThis as unknown as { __lateguardWorkerStarted?: boolean };

export function startAutoReleaseWorker() {
  if (g.__lateguardWorkerStarted) return;
  g.__lateguardWorkerStarted = true;

  setInterval(async () => {
    try {
      const invoices = await listInvoicesFromCloud();
      const pending = invoices.filter(
        (i) => i.status === "pending" && i.workDelivered && !isDisputePauseActive(i)
      );
      for (const inv of pending) {
        await evaluateInvoiceLateFeeRelease(inv).catch(() => {});
      }
    } catch {
      // Non-fatal background tick
    }
  }, 60_000);
}
