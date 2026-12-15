import { NextRequest, NextResponse } from "next/server";
import { evaluateInvoiceLateFeeRelease } from "@/lib/auto-release-worker";
import { fetchDueDateFxRate, fetchFiatAndTokenPrices } from "@/lib/coingecko";
import {
  getEscrowBalances,
  refundEscrowToClient,
  releaseEscrowDepositOnSettlement,
  verifyConfirmedSolanaTx,
} from "@/lib/escrow-vault";
import { computeInvoiceValuation } from "@/lib/late-fee";
import {
  cancelInvoiceAndRecordRefund,
  canOpenDisputePause,
  loadInvoiceFromCloud,
  lockGoodFaithDeposit,
  markWorkDelivered,
  settleInvoice,
  toggleDispute,
  toPublicInvoice,
} from "@/lib/store";
import { getVerifiedSessionWallet } from "@/lib/wallet-auth";

export async function GET(
  _req: NextRequest,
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

  const initialVal = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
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
    status: valStatus,
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
    dueDateFxRate,
  });

  const escrowBalances = await getEscrowBalances(inv.escrowVault.publicKey);

  return NextResponse.json({
    invoice: toPublicInvoice(inv),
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

  if (body.action === "lock_deposit") {
    if (!body.txSig || body.txSig.length < 32) {
      return NextResponse.json(
        { error: "A real on-chain Solana transfer signature into the Escrow Vault is required." },
        { status: 400 }
      );
    }
    const txCheck = await verifyConfirmedSolanaTx(body.txSig);
    if (!txCheck.confirmed) {
      return NextResponse.json(
        { error: txCheck.err || "Deposit transaction is not confirmed on Solana." },
        { status: 400 }
      );
    }
    const updated = await lockGoodFaithDeposit(id, {
      txSig: body.txSig,
      asset: body.asset === "SOL" ? "SOL" : "USDC",
      amountUi: Number(body.amountUi ?? 0),
      clientWallet: body.clientWallet?.trim() || undefined,
    });
    return NextResponse.json({ invoice: updated ? toPublicInvoice(updated) : null });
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
      invoice: updated ? toPublicInvoice(updated) : null,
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
      invoice: updated ? toPublicInvoice(updated) : null,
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
    if (inv.status === "settled") {
      return NextResponse.json(
        { error: "Settled invoices cannot be cancelled." },
        { status: 400 }
      );
    }
    let refundTxSig: string | undefined;
    let refundNote = "Invoice cancelled cleanly.";
    const balances = await getEscrowBalances(inv.escrowVault.publicKey);
    // Refund destination is strictly locked to the recorded clientWallet when present
    const refundDest = inv.clientWallet || body.clientWallet?.trim();

    if (balances.usdc > 0 || balances.sol > 0.001) {
      if (!refundDest || refundDest.length < 32) {
        return NextResponse.json(
          {
            error:
              "Escrow holds locked funds — no recorded client wallet found to refund.",
          },
          { status: 400 }
        );
      }
      const res = await refundEscrowToClient({
        vault: inv.escrowVault,
        clientWallet: refundDest,
        invoiceId: inv.id,
      });
      refundTxSig = res.txSig;
      refundNote = `Invoice cancelled & refunded $${res.refundedUsdc.toFixed(2)} USDC + ${res.refundedSol.toFixed(4)} SOL back to client (${res.txSig.slice(0, 10)}...).`;
    }

    const updated = await cancelInvoiceAndRecordRefund(id, refundTxSig);
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated) : null,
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
        invoice: refreshed ? toPublicInvoice(refreshed) : null,
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Late-fee release failed" },
        { status: 400 }
      );
    }
  }

  if (body.action === "settle") {
    if (!body.txSig || body.txSig.length < 32) {
      return NextResponse.json(
        { error: "A real on-chain Solana transaction signature is required to settle an invoice." },
        { status: 400 }
      );
    }
    const txCheck = await verifyConfirmedSolanaTx(body.txSig);
    if (!txCheck.confirmed) {
      return NextResponse.json(
        { error: txCheck.err || "Settlement transaction is not confirmed on Solana yet." },
        { status: 400 }
      );
    }

    // Automatically release any locked USDC Good-Faith Deposit from Escrow → Freelancer
    // so Freelancer receives 100% of Principal (Client Net Payment + Locked Escrow Deposit)!
    let escrowSettlementTxSig: string | undefined;
    try {
      const escrowBal = await getEscrowBalances(inv.escrowVault.publicKey);
      if (escrowBal.usdc > 0 && escrowBal.sol >= 0.0002) {
        const rel = await releaseEscrowDepositOnSettlement({
          vault: inv.escrowVault,
          freelancerWallet: inv.freelancerWallet,
          invoiceId: inv.id,
        });
        escrowSettlementTxSig = rel.txSig;
      }
    } catch {
      // Non-fatal if escrow has 0 USDC or already released
    }

    const updated = await settleInvoice(id, {
      txSig: body.txSig,
      tokenSymbol: body.tokenSymbol || "USDC",
      amountUsd: Number(body.amountUsd ?? inv.principalUsd),
      memoAttestation:
        body.memoAttestation ||
        `LateGuard|${inv.id}|SETTLED|$${Number(body.amountUsd ?? inv.principalUsd).toFixed(2)}_USD`,
      clientWallet: body.clientWallet?.trim() || undefined,
      escrowSettlementTxSig,
    });
    return NextResponse.json({
      invoice: updated ? toPublicInvoice(updated) : null,
      escrowSettlementTxSig,
    });
  }

  return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
}
