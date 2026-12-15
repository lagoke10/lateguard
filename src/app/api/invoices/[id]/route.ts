import { NextRequest, NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { evaluateInvoiceLateFeeRelease } from "@/lib/auto-release-worker";
import { fetchDueDateFxRate, fetchFiatAndTokenPrices } from "@/lib/coingecko";
import {
  broadcastSignedEscrowTx,
  buildSignedRefundTx,
  buildSignedSettlementReleaseTx,
  confirmSubmittedEscrowTx,
  getEscrowBalances,
  getEscrowBalancesStrict,
  verifyOnChainUsdcPayment,
} from "@/lib/escrow-vault";
import { computeInvoiceValuation } from "@/lib/late-fee";
import { executeRecoverableEscrowPayout } from "@/lib/payout-service";
import {
  addAuthorizedThirdPartyPayer,
  cancelInvoiceAndRecordRefund,
  canOpenDisputePause,
  claimVerifiedReceiptSig,
  getConfirmedLedgerBaseUnits,
  loadInvoiceFromCloud,
  lockGoodFaithDeposit,
  markWorkDelivered,
  recordClientAcceptance,
  resolveAuthorizedPayers,
  settleInvoice,
  toggleDispute,
  toPublicInvoice,
} from "@/lib/store";
import { getVerifiedSessionWallet } from "@/lib/wallet-auth";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) {
    return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  }

  let prices;
  try {
    prices = await fetchFiatAndTokenPrices(inv.freelancerCurrency);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch live CoinGecko FX rate." },
      { status: 502 }
    );
  }

  const { confirmedDepositBaseUnits, confirmedLateFeePaidBaseUnits } =
    getConfirmedLedgerBaseUnits(inv);

  const initialVal = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    confirmedDepositBaseUnits: inv.depositLocked ? confirmedDepositBaseUnits : 0,
    confirmedLateFeePaidBaseUnits,
    status: inv.status,
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
  });

  let dueDateFxRate = prices.usdToFiat;
  let fxHistoryEndpoint = "";
  if (initialVal.daysLate > 0 && inv.status === "pending") {
    const hist = await fetchDueDateFxRate(inv.freelancerCurrency, initialVal.daysLate);
    if (hist.dueRate > 0) dueDateFxRate = hist.dueRate;
    fxHistoryEndpoint = hist.endpoint;
  }

  const valuation = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    confirmedDepositBaseUnits: inv.depositLocked ? confirmedDepositBaseUnits : 0,
    confirmedLateFeePaidBaseUnits,
    status: inv.status,
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
    dueDateFxRate,
  });

  const escrowBalances = await getEscrowBalances(inv.escrowVault.publicKey);
  const sessionWallet = getVerifiedSessionWallet(req);
  const isParticipant = Boolean(
    sessionWallet &&
      (sessionWallet === inv.freelancerWallet ||
        resolveAuthorizedPayers(inv).has(sessionWallet) ||
        (inv.clientWallet && sessionWallet === inv.clientWallet))
  );

  return NextResponse.json({
    invoice: toPublicInvoice(inv, { includePrivateFields: isParticipant }),
    valuation,
    escrowBalances,
    liveFxRate: prices.usdToFiat,
    dueDateFxRate,
    tokenUsdPrices: prices.tokenUsdPrices,
    coingeckoEndpoints: [prices.sourceEndpoint, ...(fxHistoryEndpoint ? [fxHistoryEndpoint] : [])],
  });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) {
    return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  }

  const body = (await req.json()) as {
    action?:
      | "accept_terms"
      | "authorize_payer"
      | "settle"
      | "lock_deposit"
      | "release_late_fee"
      | "mark_delivered"
      | "toggle_dispute"
      | "cancel_refund";
    txSig?: string;
    tokenSymbol?: string;
    amountUsd?: number;
    amountUi?: number;
    asset?: "SOL" | "USDC";
    /** Informational only — never used for authorization or refund destination binding. */
    clientWallet?: string;
    payerWallet?: string;
    deliveryNote?: string;
    disputed?: boolean;
    disputeReason?: string;
    memoAttestation?: string;
  };

  if (body.action === "accept_terms") {
    const sessionWallet = getVerifiedSessionWallet(req);
    if (!sessionWallet) {
      return NextResponse.json(
        {
          error: "WALLET_AUTH_REQUIRED",
          message: "Verify ownership of your client Solana wallet to accept invoice terms.",
        },
        { status: 401 }
      );
    }
    if (sessionWallet === inv.freelancerWallet) {
      return NextResponse.json(
        { error: "Freelancer wallet cannot accept terms as the client." },
        { status: 403 }
      );
    }
    if (inv.clientAcceptedWallet && inv.clientAcceptedWallet !== sessionWallet) {
      return NextResponse.json(
        { error: "Invoice terms were already accepted by a different client wallet." },
        { status: 409 }
      );
    }
    const updated = await recordClientAcceptance(id, sessionWallet);
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      message: `Client wallet ${sessionWallet.slice(0, 6)}... accepted invoice terms.`,
    });
  }

  if (body.action === "authorize_payer") {
    const sessionWallet = getVerifiedSessionWallet(req);
    if (!sessionWallet) {
      return NextResponse.json(
        {
          error: "WALLET_AUTH_REQUIRED",
          message: "Verify ownership of the freelancer or accepted client wallet to authorize a third-party payer.",
        },
        { status: 401 }
      );
    }
    const isAllowedAuthorizer =
      sessionWallet === inv.freelancerWallet ||
      (inv.clientAcceptedWallet && sessionWallet === inv.clientAcceptedWallet);
    if (!isAllowedAuthorizer) {
      return NextResponse.json(
        { error: "Only the freelancer or accepted client can authorize a third-party payer." },
        { status: 403 }
      );
    }
    let canonicalPayer: string;
    try {
      canonicalPayer = new PublicKey(body.payerWallet?.trim() ?? "").toBase58();
    } catch {
      return NextResponse.json({ error: "Invalid third-party payer Solana wallet address." }, { status: 400 });
    }
    if (canonicalPayer === inv.freelancerWallet) {
      return NextResponse.json(
        { error: "Freelancer wallet cannot be registered as a third-party payer." },
        { status: 400 }
      );
    }
    const updated = await addAuthorizedThirdPartyPayer(id, canonicalPayer);
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      message: `Authorized third-party payer ${canonicalPayer.slice(0, 6)}... for ${inv.id}.`,
    });
  }

  if (body.action === "lock_deposit") {
    if (inv.status !== "pending") {
      return NextResponse.json({ error: "Only pending invoices can accept deposits." }, { status: 400 });
    }
    if (!body.txSig || body.txSig.length < 32) {
      return NextResponse.json(
        { error: "A real on-chain Solana USDC deposit signature is required." },
        { status: 400 }
      );
    }

    // Derive authorized payers strictly from server-side state (request body clientWallet is informational only)
    const authorizedPayers = resolveAuthorizedPayers(inv);
    if (authorizedPayers.size === 0) {
      return NextResponse.json(
        {
          error:
            "PAYER_AUTHORIZATION_REQUIRED: Client must accept invoice terms (or an authorized payer must be registered) before depositing.",
        },
        { status: 403 }
      );
    }

    const expectedDepositBaseUnits = Math.round(
      (Math.round(inv.principalUsd * 1_000_000) * inv.goodFaithDepositPct) / 100
    );
    const minBaseUnits = BigInt(Math.max(1, Math.floor(expectedDepositBaseUnits * 0.995)));

    const verified = await verifyOnChainUsdcPayment({
      txSig: body.txSig,
      invoiceId: inv.id,
      expectedRecipientWallet: inv.escrowVault.publicKey,
      expectedMinBaseUnits: minBaseUnits,
      authorizedPayers,
    });
    if (!verified.ok) {
      const status = verified.error.includes("PAYER_AUTHORIZATION_REQUIRED") ||
        verified.error.includes("Unauthorized payer")
        ? 403
        : 400;
      return NextResponse.json({ error: verified.error }, { status });
    }

    const claim = await claimVerifiedReceiptSig(body.txSig, inv.id);
    if (!claim.claimed) {
      return NextResponse.json(
        {
          error: `Transaction signature was already claimed for invoice ${claim.existingInvoiceId}.`,
        },
        { status: 409 }
      );
    }

    const updated = await lockGoodFaithDeposit(id, {
      txSig: body.txSig,
      asset: "USDC",
      amountUi: verified.amountUsdc,
      receipt: {
        txSig: body.txSig,
        kind: "deposit",
        payerWallet: verified.payerWallet,
        destinationWallet: verified.destinationWallet,
        mint: verified.mint,
        amountBaseUnits: verified.amountBaseUnits,
        amountUsdc: verified.amountUsdc,
        verifiedAtIso: new Date().toISOString(),
      },
    });
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      verifiedReceipt: updated?.depositReceipt,
      message: `Verified $${verified.amountUsdc.toFixed(2)} USDC deposit on-chain from ${verified.payerWallet.slice(0, 6)}...`,
    });
  }

  if (body.action === "mark_delivered") {
    const sessionWallet = getVerifiedSessionWallet(req);
    if (!sessionWallet || sessionWallet !== inv.freelancerWallet) {
      return NextResponse.json(
        {
          error: "WALLET_AUTH_REQUIRED",
          message: "Verify ownership of the freelancer wallet to mark work delivered.",
        },
        { status: 401 }
      );
    }
    const updated = await markWorkDelivered(id, body.deliveryNote);
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      message: "Deliverable marked as submitted — late-fee protection is now armed.",
    });
  }

  if (body.action === "toggle_dispute") {
    const sessionWallet = getVerifiedSessionWallet(req);
    if (!sessionWallet) {
      return NextResponse.json(
        {
          error: "WALLET_AUTH_REQUIRED",
          message: "Verify ownership of your Solana wallet to manage a Dispute Pause.",
        },
        { status: 401 }
      );
    }
    if (Boolean(body.disputed)) {
      const check = canOpenDisputePause(inv, sessionWallet, body.disputeReason);
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: 400 });
      }
    } else {
      if (sessionWallet === inv.freelancerWallet) {
        return NextResponse.json(
          { error: "Only the client wallet can lift an active Dispute Pause early." },
          { status: 403 }
        );
      }
      if (inv.clientWallet && sessionWallet !== inv.clientWallet) {
        return NextResponse.json(
          { error: "Only the recorded client wallet can lift this Dispute Pause." },
          { status: 403 }
        );
      }
    }
    const updated = await toggleDispute(id, {
      disputed: Boolean(body.disputed),
      reason: body.disputeReason,
      clientWallet: sessionWallet,
    });
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      message: Boolean(body.disputed)
        ? "One-time 72h Dispute Pause enabled — logged on ProofPay. Normal enforcement auto-resumes when the window expires."
        : "Dispute Pause lifted — normal contract terms resumed.",
    });
  }

  if (body.action === "cancel_refund") {
    const sessionWallet = getVerifiedSessionWallet(req);
    if (!sessionWallet || sessionWallet !== inv.freelancerWallet) {
      return NextResponse.json(
        {
          error: "WALLET_AUTH_REQUIRED",
          message:
            "Only the verified freelancer wallet can cancel an invoice and release a 100% escrow refund.",
        },
        { status: 401 }
      );
    }
    if (inv.status === "settled" || inv.status === "cancelled") {
      return NextResponse.json(
        { error: "Settled or already-cancelled invoices cannot be cancelled again." },
        { status: 400 }
      );
    }

    // Fail closed immediately on funded/legacy invoices lacking an immutable verifiedFundingWallet binding
    if (
      (inv.depositLocked || (inv.verifiedDepositUsdc ?? 0) > 0) &&
      (!inv.verifiedFundingWallet || inv.verifiedFundingWallet.length < 32)
    ) {
      return NextResponse.json(
        {
          error:
            "REFUND_BINDING_MISSING: Escrow holds funds, but this legacy invoice has no verified on-chain funding receipt binding a refund destination. Manual verified recovery is required.",
        },
        { status: 400 }
      );
    }

    let balances;
    try {
      balances = await getEscrowBalancesStrict(inv.escrowVault.publicKey);
    } catch (err) {
      return NextResponse.json(
        {
          error:
            err instanceof Error
              ? `Cannot verify escrow balance on Solana RPC (${err.message}); cancellation aborted to protect funds.`
              : "Cannot verify escrow balance on Solana RPC; cancellation aborted.",
        },
        { status: 502 }
      );
    }

    if (balances.usdc <= 0 && balances.sol <= 0.001) {
      const updated = await cancelInvoiceAndRecordRefund(id);
      return NextResponse.json({
        invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
        message: "Invoice cancelled cleanly (0 funds in escrow).",
      });
    }

    // Refund destination is strictly bound to verifiedFundingWallet (safe fail-closed for legacy invoices without verified binding!)
    const refundDest = inv.verifiedFundingWallet;
    if (!refundDest || refundDest.length < 32) {
      return NextResponse.json(
        {
          error:
            "REFUND_BINDING_MISSING: Escrow holds funds, but this legacy invoice has no verified on-chain funding receipt binding a refund destination. Manual verified recovery is required.",
        },
        { status: 400 }
      );
    }

    const payoutRes = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `cancel-refund:${inv.id}`,
      kind: "cancel_refund",
      chain: {
        buildAndSign: (freshInv) =>
          buildSignedRefundTx({
            vault: freshInv.escrowVault,
            clientWallet: refundDest,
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

    const refreshed = await loadInvoiceFromCloud(id);
    if (payoutRes.status === "confirmed" || payoutRes.status === "already_applied") {
      return NextResponse.json({
        invoice: refreshed ? toPublicInvoice(refreshed, { includePrivateFields: true }) : null,
        refundTxSig: payoutRes.txSig,
        message: payoutRes.message,
      });
    }

    const httpStatus =
      payoutRes.status === "outcome_unknown" || payoutRes.status === "locked"
        ? 202
        : payoutRes.status === "storage_error"
          ? 503
          : 400;
    return NextResponse.json(
      {
        error: payoutRes.message,
        refundTxSig: payoutRes.txSig,
        payoutStatus: payoutRes.status,
        invoice: refreshed ? toPublicInvoice(refreshed, { includePrivateFields: true }) : null,
      },
      { status: httpStatus }
    );
  }

  if (body.action === "release_late_fee") {
    try {
      const result = await evaluateInvoiceLateFeeRelease(inv);
      const refreshed = await loadInvoiceFromCloud(id);
      return NextResponse.json({
        result,
        invoice: refreshed ? toPublicInvoice(refreshed, { includePrivateFields: true }) : null,
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Late-fee release failed" },
        { status: 400 }
      );
    }
  }

  if (body.action === "settle") {
    if (inv.status === "settled" || inv.status === "cancelled") {
      return NextResponse.json(
        { error: `Invoice is already ${inv.status}.` },
        { status: 400 }
      );
    }
    if (!body.txSig || body.txSig.length < 32) {
      return NextResponse.json(
        { error: "A real on-chain Solana USDC settlement signature is required." },
        { status: 400 }
      );
    }

    // Derive authorized payers strictly from server-side state (request body clientWallet is informational only)
    const authorizedPayers = resolveAuthorizedPayers(inv);
    if (authorizedPayers.size === 0) {
      return NextResponse.json(
        {
          error:
            "PAYER_AUTHORIZATION_REQUIRED: Client must accept invoice terms (or an authorized payer must be registered) before settlement verification.",
        },
        { status: 403 }
      );
    }

    // Single shared integer base-unit accounting (no double-charged late fees!)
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
      status: inv.status,
      liveFxRate: 1,
    });

    const minBaseUnits = BigInt(Math.max(1, Math.floor(val.netDueBaseUnits * 0.995)));
    const verified = await verifyOnChainUsdcPayment({
      txSig: body.txSig,
      invoiceId: inv.id,
      expectedRecipientWallet: inv.freelancerWallet,
      expectedMinBaseUnits: minBaseUnits,
      authorizedPayers,
    });
    if (!verified.ok) {
      const status = verified.error.includes("PAYER_AUTHORIZATION_REQUIRED") ||
        verified.error.includes("Unauthorized payer")
        ? 403
        : 400;
      return NextResponse.json({ error: verified.error }, { status });
    }

    const claim = await claimVerifiedReceiptSig(body.txSig, inv.id);
    if (!claim.claimed) {
      return NextResponse.json(
        {
          error: `Transaction signature was already claimed for invoice ${claim.existingInvoiceId}.`,
        },
        { status: 409 }
      );
    }

    const settlementReceipt = {
      txSig: body.txSig,
      kind: "settlement" as const,
      payerWallet: verified.payerWallet,
      destinationWallet: verified.destinationWallet,
      mint: verified.mint,
      amountBaseUnits: verified.amountBaseUnits,
      amountUsdc: verified.amountUsdc,
      verifiedAtIso: new Date().toISOString(),
    };

    // Persist verified client settlement receipt first (status = settlement_pending_escrow until escrow check completes)
    await settleInvoice(id, {
      txSig: body.txSig,
      tokenSymbol: "USDC",
      amountUsd: verified.amountUsdc,
      memoAttestation:
        body.memoAttestation ||
        `LateGuard|${inv.id}|SETTLED|$${verified.amountUsdc.toFixed(2)}_USDC`,
      settlementReceipt,
      status: "settlement_pending_escrow",
    });

    // Check remaining escrow balance strictly & release via shared recoverable payout flow
    let escrowBal;
    try {
      escrowBal = await getEscrowBalancesStrict(inv.escrowVault.publicKey);
    } catch (err) {
      const pendingInv = await loadInvoiceFromCloud(id);
      return NextResponse.json(
        {
          invoice: pendingInv ? toPublicInvoice(pendingInv, { includePrivateFields: true }) : null,
          warning:
            err instanceof Error
              ? `Client payment verified, but escrow RPC read failed (${err.message}). Marked settlement_pending_escrow for scheduled reconciliation.`
              : "Client payment verified, but escrow RPC read failed; marked settlement_pending_escrow.",
        },
        { status: 202 }
      );
    }

    if (escrowBal.usdc <= 0.01) {
      const finalized = await settleInvoice(id, {
        txSig: body.txSig,
        tokenSymbol: "USDC",
        amountUsd: verified.amountUsdc,
        memoAttestation:
          body.memoAttestation ||
          `LateGuard|${inv.id}|SETTLED|$${verified.amountUsdc.toFixed(2)}_USDC`,
        settlementReceipt,
        status: "settled",
      });
      return NextResponse.json({
        invoice: finalized ? toPublicInvoice(finalized, { includePrivateFields: true }) : null,
      });
    }

    const payoutRes = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `settle-escrow:${inv.id}`,
      kind: "settlement_escrow_release",
      chain: {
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

    const refreshed = await loadInvoiceFromCloud(id);
    if (payoutRes.status === "confirmed" || payoutRes.status === "already_applied") {
      return NextResponse.json({
        invoice: refreshed ? toPublicInvoice(refreshed, { includePrivateFields: true }) : null,
        escrowSettlementTxSig: payoutRes.txSig,
      });
    }

    return NextResponse.json(
      {
        invoice: refreshed ? toPublicInvoice(refreshed, { includePrivateFields: true }) : null,
        escrowSettlementTxSig: payoutRes.txSig,
        warning: payoutRes.message,
      },
      { status: 202 }
    );
  }

  return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
}
