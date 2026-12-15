import { NextRequest, NextResponse } from "next/server";
import { evaluateInvoiceLateFeeRelease } from "@/lib/auto-release-worker";
import { fetchDueDateFxRate, fetchFiatAndTokenPrices } from "@/lib/coingecko";
import {
  getEscrowBalances,
  getEscrowBalancesStrict,
  refundEscrowToClient,
  releaseEscrowDepositOnSettlement,
  verifyOnChainUsdcPayment,
} from "@/lib/escrow-vault";
import { computeInvoiceValuation } from "@/lib/late-fee";
import {
  cancelInvoiceAndRecordRefund,
  canOpenDisputePause,
  claimVerifiedReceiptSig,
  loadInvoiceFromCloud,
  lockGoodFaithDeposit,
  markWorkDelivered,
  recordClientAcceptance,
  recordPayoutAttempt,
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

  const valStatus = inv.status === "settled" ? "settled" : "pending";
  const verifiedRemainingEscrowUsdc =
    typeof inv.verifiedDepositUsdc === "number"
      ? Math.max(0, inv.verifiedDepositUsdc - (inv.lateFeeReleasedUsd ?? 0))
      : undefined;

  const initialVal = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    verifiedRemainingEscrowUsdc,
    status: valStatus,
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
    verifiedRemainingEscrowUsdc,
    status: valStatus,
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
    dueDateFxRate,
  });

  const escrowBalances = await getEscrowBalances(inv.escrowVault.publicKey);
  const sessionWallet = getVerifiedSessionWallet(req);
  const isParticipant = Boolean(
    sessionWallet &&
      (sessionWallet === inv.freelancerWallet ||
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
    clientWallet?: string;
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
    const updated = await recordClientAcceptance(id, sessionWallet);
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      message: `Client wallet ${sessionWallet.slice(0, 6)}... accepted invoice terms.`,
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
    const expectedDepositUsd = Number(
      ((inv.principalUsd * inv.goodFaithDepositPct) / 100).toFixed(2)
    );
    // Allow 0.5% tolerance (1 cent minimum) for rounding, while rejecting underpayments
    const minBaseUnits = BigInt(Math.max(1, Math.floor(expectedDepositUsd * 1e6 * 0.995)));

    const verified = await verifyOnChainUsdcPayment({
      txSig: body.txSig,
      invoiceId: inv.id,
      expectedRecipientWallet: inv.escrowVault.publicKey,
      expectedMinBaseUnits: minBaseUnits,
      expectedPayerWallet: body.clientWallet?.trim() || undefined,
    });
    if (!verified.ok) {
      return NextResponse.json({ error: verified.error }, { status: 400 });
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
      clientWallet: verified.payerWallet,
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

    // Fail closed on RPC balance outage so we NEVER cancel while escrow holds funds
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

    let refundTxSig: string | undefined;
    let refundNote = "Invoice cancelled cleanly (0 funds in escrow).";
    // Refund destination is strictly bound to verified funding receipt / recorded client wallet (NEVER arbitrary body!)
    const refundDest = inv.verifiedFundingWallet || inv.clientWallet;

    if (balances.usdc > 0 || balances.sol > 0.001) {
      if (!refundDest || refundDest.length < 32) {
        return NextResponse.json(
          {
            error:
              "Escrow holds locked funds, but no verified client funding wallet is recorded on this invoice.",
          },
          { status: 400 }
        );
      }

      const attemptId = `refund-${inv.id}-${Date.now()}`;
      const res = await refundEscrowToClient({
        vault: inv.escrowVault,
        clientWallet: refundDest,
        invoiceId: inv.id,
      });

      await recordPayoutAttempt(inv.id, {
        id: attemptId,
        kind: "cancel_refund",
        status: res.status,
        txSig: res.txSig,
        blockhash: res.blockhash,
        lastValidBlockHeight: res.lastValidBlockHeight,
        amountUsdc: res.refundedUsdc,
        amountSol: res.refundedSol,
        destinationWallet: refundDest,
        createdAtIso: new Date().toISOString(),
        updatedAtIso: new Date().toISOString(),
        error: res.error,
      });

      if (res.status !== "confirmed") {
        return NextResponse.json(
          {
            error:
              res.error ||
              `Refund tx (${res.txSig.slice(0, 10)}...) is ${res.status}; invoice remains open until confirmed or reconciled.`,
            refundTxSig: res.txSig,
            payoutStatus: res.status,
          },
          { status: 202 }
        );
      }

      refundTxSig = res.txSig;
      refundNote = `Invoice cancelled & confirmed refund of $${res.refundedUsdc.toFixed(2)} USDC + ${res.refundedSol.toFixed(4)} SOL to ${refundDest.slice(0, 6)}... (${res.txSig.slice(0, 10)}...).`;
    }

    const updated = await cancelInvoiceAndRecordRefund(id, refundTxSig);
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
      refundTxSig,
      message: refundNote,
    });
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

    // Compute exact remaining net USDC due using actual verified remaining escrow collateral
    const verifiedRemainingEscrowUsdc =
      typeof inv.verifiedDepositUsdc === "number"
        ? Math.max(0, inv.verifiedDepositUsdc - (inv.lateFeeReleasedUsd ?? 0))
        : undefined;
    const val = computeInvoiceValuation({
      principalUsd: inv.principalUsd,
      dueDateIso: inv.dueDateIso,
      tiers: inv.tiers,
      goodFaithDepositPct: inv.goodFaithDepositPct,
      depositLocked: inv.depositLocked,
      verifiedRemainingEscrowUsdc,
      status: "pending",
      liveFxRate: 1,
    });

    const minBaseUnits = BigInt(Math.max(1, Math.floor(val.netDueUsd * 1e6 * 0.995)));
    const verified = await verifyOnChainUsdcPayment({
      txSig: body.txSig,
      invoiceId: inv.id,
      expectedRecipientWallet: inv.freelancerWallet,
      expectedMinBaseUnits: minBaseUnits,
      expectedPayerWallet: body.clientWallet?.trim() || undefined,
    });
    if (!verified.ok) {
      return NextResponse.json({ error: verified.error }, { status: 400 });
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

    // Release any locked USDC deposit from Escrow → Freelancer, NEVER silently swallowing failures!
    let escrowSettlementTxSig: string | undefined;
    let finalStatus: "settled" | "settlement_pending_escrow" = "settled";
    let warning: string | undefined;

    try {
      const escrowBal = await getEscrowBalancesStrict(inv.escrowVault.publicKey);
      if (escrowBal.usdc > 0.01) {
        const attemptId = `settle-escrow-${inv.id}-${Date.now()}`;
        const rel = await releaseEscrowDepositOnSettlement({
          vault: inv.escrowVault,
          freelancerWallet: inv.freelancerWallet,
          invoiceId: inv.id,
        });

        await recordPayoutAttempt(inv.id, {
          id: attemptId,
          kind: "settlement_escrow_release",
          status: rel.status,
          txSig: rel.txSig,
          blockhash: rel.blockhash,
          lastValidBlockHeight: rel.lastValidBlockHeight,
          amountUsdc: rel.releasedUsdc,
          destinationWallet: inv.freelancerWallet,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
          error: rel.error,
        });

        escrowSettlementTxSig = rel.txSig;
        if (rel.status !== "confirmed") {
          finalStatus = "settlement_pending_escrow";
          warning =
            rel.error ||
            `Client payment verified, but escrow release (${rel.txSig.slice(0, 10)}...) is ${rel.status} and requires reconciliation.`;
        }
      }
    } catch (err) {
      finalStatus = "settlement_pending_escrow";
      warning =
        err instanceof Error
          ? `Client payment verified, but escrow release failed (${err.message}). Marked settlement_pending_escrow for reconciliation.`
          : "Client payment verified, but escrow release failed; marked settlement_pending_escrow.";
    }

    const updated = await settleInvoice(id, {
      txSig: body.txSig,
      tokenSymbol: "USDC",
      amountUsd: verified.amountUsdc,
      memoAttestation:
        body.memoAttestation ||
        `LateGuard|${inv.id}|SETTLED|$${verified.amountUsdc.toFixed(2)}_USDC`,
      clientWallet: verified.payerWallet,
      escrowSettlementTxSig,
      settlementReceipt,
      status: finalStatus,
    });

    return NextResponse.json(
      {
        invoice: updated ? toPublicInvoice(updated, { includePrivateFields: true }) : null,
        escrowSettlementTxSig,
        warning,
      },
      { status: finalStatus === "settled" ? 200 : 202 }
    );
  }

  return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
}
