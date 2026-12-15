import {
  confirmSubmittedEscrowTx,
  type EscrowTxConfirmStatus,
} from "./escrow-vault";
import {
  acquireInvoiceReleaseLock,
  loadInvoiceFromCloud,
  releaseInvoiceReleaseLock,
  saveInvoiceToCloud,
  type PayoutAttempt,
  type StoredInvoice,
} from "./store";

export type EscrowPayoutKind = PayoutAttempt["kind"];

export interface SignedPayoutPayload {
  txSig: string;
  blockhash: string;
  lastValidBlockHeight: number;
  serializedTx: Uint8Array;
  amountBaseUnits: number;
  amountUsdc: number;
  amountSol?: number;
  destinationWallet: string;
}

export interface PayoutStorageAdapter {
  loadInvoice: (id: string) => Promise<StoredInvoice | undefined>;
  saveInvoice: (inv: StoredInvoice) => Promise<void>;
  acquireLock: (invoiceId: string, ttlSeconds?: number) => Promise<string | null>;
  releaseLock: (invoiceId: string, token: string) => Promise<void>;
}

export interface PayoutChainAdapter {
  buildAndSign: (inv: StoredInvoice) => Promise<SignedPayoutPayload>;
  broadcast: (serializedTx: Uint8Array) => Promise<string>;
  confirm: (params: {
    txSig: string;
    lastValidBlockHeight: number;
  }) => Promise<{ status: EscrowTxConfirmStatus; error?: string }>;
}

export interface PayoutExecutionResult {
  status:
    | "confirmed"
    | "outcome_unknown"
    | "failed"
    | "expired"
    | "locked"
    | "storage_error"
    | "already_applied";
  attempt?: PayoutAttempt;
  txSig?: string;
  message: string;
}

const DEFAULT_STORAGE: PayoutStorageAdapter = {
  loadInvoice: loadInvoiceFromCloud,
  saveInvoice: saveInvoiceToCloud,
  acquireLock: acquireInvoiceReleaseLock,
  releaseLock: releaseInvoiceReleaseLock,
};

function isDefinitivePreBroadcastRejection(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  return (
    msg.includes("simulation failed") ||
    msg.includes("insufficient funds") ||
    msg.includes("custom program error") ||
    msg.includes("invalid account data") ||
    msg.includes("account not found")
  );
}

/**
 * Applies a confirmed PayoutAttempt to the invoice ledger and final status EXACTLY ONCE.
 * Idempotent via `attempt.appliedToLedger === true`.
 */
export function applyConfirmedPayoutToInvoice(
  inv: StoredInvoice,
  attempt: PayoutAttempt,
  meta?: { daysLate?: number; accruedLateFeeUsd?: number; note?: string }
): void {
  if (attempt.appliedToLedger) return;

  if (attempt.kind === "late_fee_release") {
    inv.lateFeeReleased = true;
    inv.lateFeeReleaseTxSig = attempt.txSig;
    inv.lateFeeReleasedUsd = Number(
      ((inv.lateFeeReleasedUsd ?? 0) + attempt.amountUsdc).toFixed(2)
    );
    inv.lateFeeReleasedUsdc = Number(
      ((inv.lateFeeReleasedUsdc ?? 0) + attempt.amountUsdc).toFixed(6)
    );
    inv.delayRecord = {
      recordedAtIso: new Date().toISOString(),
      daysLate: meta?.daysLate ?? inv.delayRecord?.daysLate ?? 0,
      lateFeeUsd: meta?.accruedLateFeeUsd ?? inv.lateFeeReleasedUsd,
      visibility: inv.delayVisibility,
      releasedUsdc: inv.lateFeeReleasedUsdc,
      releaseTxSig: attempt.txSig,
      note:
        meta?.note ??
        `Confirmed $${attempt.amountUsdc.toFixed(2)} USDC late-fee payout (${attempt.txSig?.slice(0, 10) ?? ""}...).`,
    };
  } else if (attempt.kind === "settlement_escrow_release") {
    inv.escrowSettlementTxSig = attempt.txSig;
    inv.status = "settled";
    inv.disputed = false;
    if (!inv.settledAtIso) inv.settledAtIso = new Date().toISOString();
  } else if (attempt.kind === "cancel_refund") {
    inv.refundTxSig = attempt.txSig;
    inv.status = "cancelled";
    if (!inv.cancelledAtIso) inv.cancelledAtIso = new Date().toISOString();
  }

  attempt.appliedToLedger = true;
  attempt.updatedAtIso = new Date().toISOString();
}

function upsertAttempt(inv: StoredInvoice, attempt: PayoutAttempt): void {
  const list = inv.payoutLedger ?? [];
  const idx = list.findIndex((p) => p.operationId === attempt.operationId);
  if (idx >= 0) {
    list[idx] = attempt;
  } else {
    list.push(attempt);
  }
  inv.payoutLedger = list;
}

/**
 * Shared, recoverable execution flow for all server-signed escrow payouts:
 * - late_fee_release
 * - settlement_escrow_release
 * - cancel_refund
 *
 * Guarantees:
 * 1. Per-invoice distributed lock prevents overlapping workers from double-broadcasting.
 * 2. Stable operationId reconciles existing pending/submitted/outcome_unknown/unapplied-confirmed attempts.
 * 3. Pre-broadcast durable write (status: "pending_submit", txSig, blockhash, lastValidBlockHeight) MUST succeed
 *    before broadcast — if storage fails, aborts before broadcasting.
 * 4. RPC send timeout transitions to "outcome_unknown" (retaining reservation) instead of failing & retrying.
 * 5. Confirmed payouts update invoice ledger & final status exactly once (even after a post-confirm write crash).
 */
export async function executeRecoverableEscrowPayout(params: {
  invoiceId: string;
  operationId: string;
  kind: EscrowPayoutKind;
  chain: PayoutChainAdapter;
  storage?: PayoutStorageAdapter;
  meta?: { daysLate?: number; accruedLateFeeUsd?: number; note?: string };
  reconcileOnly?: boolean;
}): Promise<PayoutExecutionResult> {
  const storage = params.storage ?? DEFAULT_STORAGE;
  const lockToken = await storage.acquireLock(params.invoiceId, 45);
  if (!lockToken) {
    return {
      status: "locked",
      message: "Another escrow operation is already in progress for this invoice.",
    };
  }

  try {
    const inv = await storage.loadInvoice(params.invoiceId);
    if (!inv) {
      return { status: "failed", message: "Invoice not found." };
    }

    const ledger = inv.payoutLedger ?? [];
    const matching = ledger.filter((p) => p.operationId === params.operationId);
    const existing =
      matching.find((p) => p.status === "confirmed") ??
      matching.find(
        (p) =>
          p.status === "pending_submit" ||
          p.status === "submitted" ||
          p.status === "outcome_unknown"
      ) ??
      matching[matching.length - 1];

    // 1. Reconcile existing attempt for this exact operationId
    if (existing) {
      if (existing.status === "confirmed") {
        if (!existing.appliedToLedger) {
          applyConfirmedPayoutToInvoice(inv, existing, params.meta);
          await storage.saveInvoice(inv);
          return {
            status: "confirmed",
            attempt: existing,
            txSig: existing.txSig,
            message: `Recovered post-confirmation ledger write for ${existing.operationId}.`,
          };
        }
        return {
          status: "already_applied",
          attempt: existing,
          txSig: existing.txSig,
          message: `Payout ${existing.operationId} was already confirmed and applied.`,
        };
      }

      if (
        (existing.status === "pending_submit" ||
          existing.status === "submitted" ||
          existing.status === "outcome_unknown") &&
        existing.txSig &&
        typeof existing.lastValidBlockHeight === "number"
      ) {
        const rec = await params.chain.confirm({
          txSig: existing.txSig,
          lastValidBlockHeight: existing.lastValidBlockHeight,
        });
        existing.status = rec.status;
        existing.error = rec.error;
        existing.updatedAtIso = new Date().toISOString();

        if (rec.status === "confirmed") {
          applyConfirmedPayoutToInvoice(inv, existing, params.meta);
          await storage.saveInvoice(inv);
          return {
            status: "confirmed",
            attempt: existing,
            txSig: existing.txSig,
            message: `Reconciled confirmed ${existing.kind} (${existing.txSig.slice(0, 10)}...).`,
          };
        }

        if (rec.status === "outcome_unknown") {
          await storage.saveInvoice(inv);
          return {
            status: "outcome_unknown",
            attempt: existing,
            txSig: existing.txSig,
            message:
              rec.error ||
              `Original tx (${existing.txSig.slice(0, 10)}...) is still unresolved — funds remain reserved.`,
          };
        }

        // Definitively failed or expired: persist terminal state, then allow replacement if not reconcileOnly
        await storage.saveInvoice(inv);
        if (params.reconcileOnly) {
          return {
            status: rec.status,
            attempt: existing,
            txSig: existing.txSig,
            message: rec.error || `Original tx ${rec.status}; ready for clean retry.`,
          };
        }
      }
    }

    if (params.reconcileOnly) {
      return {
        status: "already_applied",
        message: "No unresolved payout attempt to reconcile.",
      };
    }

    // 2. Block creating a new payout if ANY other unresolved attempt of the same kind exists
    const otherUnresolved = ledger.find(
      (p) =>
        p.operationId !== params.operationId &&
        p.kind === params.kind &&
        (p.status === "pending_submit" ||
          p.status === "submitted" ||
          p.status === "outcome_unknown")
    );
    if (otherUnresolved) {
      return {
        status: "outcome_unknown",
        attempt: otherUnresolved,
        txSig: otherUnresolved.txSig,
        message: `Unresolved ${params.kind} (${otherUnresolved.operationId}) must reconcile before creating a new payout.`,
      };
    }

    // 3. Build & sign transaction BEFORE broadcasting
    const signed = await params.chain.buildAndSign(inv);
    const nowIso = new Date().toISOString();
    const attempt: PayoutAttempt = {
      id: `${params.operationId}:${Date.now()}`,
      operationId: params.operationId,
      kind: params.kind,
      status: "pending_submit",
      txSig: signed.txSig,
      blockhash: signed.blockhash,
      lastValidBlockHeight: signed.lastValidBlockHeight,
      amountBaseUnits: String(signed.amountBaseUnits),
      amountUsdc: signed.amountUsdc,
      amountSol: signed.amountSol,
      destinationWallet: signed.destinationWallet,
      appliedToLedger: false,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    // 4. Durable pre-broadcast persistence — FAIL CLOSED if storage cannot record the intent!
    upsertAttempt(inv, attempt);
    if (params.kind === "cancel_refund" && inv.status === "pending") {
      inv.status = "refund_pending";
    }
    try {
      await storage.saveInvoice(inv);
    } catch (err) {
      return {
        status: "storage_error",
        message:
          err instanceof Error
            ? `Aborted before broadcast: ${err.message}`
            : "Aborted before broadcast: durable storage write failed.",
      };
    }

    // 5. Broadcast signed transaction (hard-blocked from real chain in VITEST when default broadcaster is used)
    try {
      const sentSig = await params.chain.broadcast(signed.serializedTx);
      attempt.txSig = sentSig || signed.txSig;
      attempt.status = "submitted";
      attempt.updatedAtIso = new Date().toISOString();
      await storage.saveInvoice(inv);
    } catch (err) {
      if (isDefinitivePreBroadcastRejection(err)) {
        attempt.status = "failed";
        attempt.error = err instanceof Error ? err.message : "Pre-broadcast rejection";
        attempt.updatedAtIso = new Date().toISOString();
        await storage.saveInvoice(inv);
        return {
          status: "failed",
          attempt,
          txSig: attempt.txSig,
          message: attempt.error,
        };
      }
      // Ambiguous RPC timeout / network failure: keep in outcome_unknown & keep funds reserved!
      attempt.status = "outcome_unknown";
      attempt.error =
        err instanceof Error
          ? `Ambiguous send error (${err.message}) — retaining reservation until reconciled.`
          : "Ambiguous send error — retaining reservation until reconciled.";
      attempt.updatedAtIso = new Date().toISOString();
      await storage.saveInvoice(inv).catch(() => {});
      return {
        status: "outcome_unknown",
        attempt,
        txSig: attempt.txSig,
        message: attempt.error,
      };
    }

    // 6. Confirm submitted transaction using its exact lastValidBlockHeight
    const conf = await params.chain.confirm({
      txSig: attempt.txSig!,
      lastValidBlockHeight: signed.lastValidBlockHeight,
    });

    attempt.status = conf.status;
    attempt.error = conf.error;
    attempt.updatedAtIso = new Date().toISOString();

    if (conf.status === "confirmed") {
      // Persist confirmation status; if this write fails, a later retry will reconcile txSig
      // and apply the ledger update exactly once without rebroadcasting.
      applyConfirmedPayoutToInvoice(inv, attempt, params.meta);
      try {
        await storage.saveInvoice(inv);
      } catch (err) {
        return {
          status: "storage_error",
          attempt,
          txSig: attempt.txSig,
          message: `Transaction confirmed (${attempt.txSig!.slice(0, 10)}...) but post-confirmation storage write failed (${err instanceof Error ? err.message : String(err)}). Scheduled reconciliation will apply ledger state once without rebroadcasting.`,
        };
      }
      return {
        status: "confirmed",
        attempt,
        txSig: attempt.txSig,
        message: `Confirmed ${params.kind} ($${attempt.amountUsdc.toFixed(2)} USDC, ${attempt.txSig!.slice(0, 10)}...).`,
      };
    }

    await storage.saveInvoice(inv).catch(() => {});
    return {
      status: conf.status,
      attempt,
      txSig: attempt.txSig,
      message: conf.error || `Payout ${attempt.txSig!.slice(0, 10)}... is ${conf.status}.`,
    };
  } finally {
    await storage.releaseLock(params.invoiceId, lockToken);
  }
}

/**
 * Reconciles all pending/submitted/outcome_unknown/unapplied-confirmed payouts on an invoice
 * (covers refunds, final settlement escrow releases, AND late-fee payouts during scheduled cron ticks).
 */
export async function reconcilePendingPayoutsForInvoice(params: {
  invoice: StoredInvoice;
  confirm?: (p: { txSig: string; lastValidBlockHeight: number }) => Promise<{
    status: EscrowTxConfirmStatus;
    error?: string;
  }>;
  storage?: PayoutStorageAdapter;
}): Promise<PayoutExecutionResult[]> {
  const results: PayoutExecutionResult[] = [];
  const unresolved = (params.invoice.payoutLedger ?? []).filter(
    (p) =>
      p.status === "pending_submit" ||
      p.status === "submitted" ||
      p.status === "outcome_unknown" ||
      (p.status === "confirmed" && !p.appliedToLedger)
  );

  for (const attempt of unresolved) {
    const res = await executeRecoverableEscrowPayout({
      invoiceId: params.invoice.id,
      operationId: attempt.operationId,
      kind: attempt.kind,
      storage: params.storage,
      reconcileOnly: true,
      chain: {
        buildAndSign: async () => {
          throw new Error("Reconcile-only must never build a new transaction.");
        },
        broadcast: async () => {
          throw new Error("Reconcile-only must never broadcast.");
        },
        confirm:
          params.confirm ??
          ((p) =>
            confirmSubmittedEscrowTx({
              txSig: p.txSig,
              lastValidBlockHeight: p.lastValidBlockHeight,
              maxPolls: 2,
              pollMs: 400,
            })),
      },
    });
    results.push(res);
  }
  return results;
}
