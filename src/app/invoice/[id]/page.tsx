"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import {
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Lock,
  PauseCircle,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { TopNav } from "@/components/layout/TopNav";
import { FooterAttribution } from "@/components/layout/FooterAttribution";
import { formatFiat, PAYMENT_TOKENS, SOL_MEMO_PROGRAM_ID, USDC_MINT } from "@/lib/catalog";
import type { PublicInvoice } from "@/lib/store";
import type { InvoiceValuation } from "@/lib/late-fee";
import type { TokenSafetyReport } from "@/lib/coingecko";
import type { JupiterQuoteSummary } from "@/lib/jupiter";
import type { EscrowBalances } from "@/lib/escrow-vault";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

function deriveAta(owner: PublicKey, mint: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

function buildCreateAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

function buildSplTransferIx(
  sourceAta: PublicKey,
  destAta: PublicKey,
  owner: PublicKey,
  rawAmount: bigint
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 3;
  data.writeBigUInt64LE(rawAmount, 1);
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

interface InvoicePayload {
  invoice: PublicInvoice;
  valuation: InvoiceValuation;
  escrowBalances: EscrowBalances;
  liveFxRate: number;
  dueDateFxRate: number;
  tokenUsdPrices: Record<string, number>;
  coingeckoEndpoints: string[];
}

export default function InvoiceDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const { connection } = useConnection();
  const { publicKey, sendTransaction, signMessage } = useWallet();

  const [data, setData] = useState<InvoicePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"pay" | "escrow">("pay");
  const [selectedMint, setSelectedMint] = useState(USDC_MINT);
  const [customMint, setCustomMint] = useState("");
  const [safetyReport, setSafetyReport] = useState<TokenSafetyReport | null>(null);
  const [jupiterQuote, setJupiterQuote] = useState<JupiterQuoteSummary | null>(null);
  const [checkingToken, setCheckingToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deliveryNote, setDeliveryNote] = useState("");
  const [disputeReason, setDisputeReason] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [copiedBlink, setCopiedBlink] = useState(false);
  const [copiedInvoiceUrl, setCopiedInvoiceUrl] = useState(false);

  const loadInvoice = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/invoices/${encodeURIComponent(id)}`);
      const json = await res.json();
      if (!res.ok) {
        setData(null);
        setLoadError(json.error || `Invoice "${id}" was not found.`);
      } else {
        setData(json);
      }
    } catch (err) {
      setData(null);
      setLoadError(err instanceof Error ? err.message : "Failed to load invoice.");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    loadInvoice();
  }, [loadInvoice]);

  const activeMint = customMint.trim().length >= 32 ? customMint.trim() : selectedMint;

  useEffect(() => {
    if (!data || data.invoice.status !== "pending") return;
    let cancelled = false;
    async function runSafetyGate() {
      setCheckingToken(true);
      try {
        const res = await fetch(
          `/api/token-safety?mint=${encodeURIComponent(activeMint)}&amountUsd=${data!.valuation.netDueUsd}`
        );
        const json = await res.json();
        if (!cancelled && res.ok) {
          setSafetyReport(json.report);
          setJupiterQuote(json.jupiterQuote);
        }
      } finally {
        if (!cancelled) setCheckingToken(false);
      }
    }
    runSafetyGate();
    return () => {
      cancelled = true;
    };
  }, [activeMint, data]);

  async function handleSettleOnChain() {
    if (!data || !safetyReport || safetyReport.safetyStatus === "BLOCKED") return;
    if (!publicKey || !sendTransaction) {
      setStatusMessage("Connect Phantom or Solflare in the top bar first to settle on Solana Mainnet.");
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    const inv = data.invoice;
    const val = data.valuation;
    const memoText = `LateGuard|${inv.id}|${val.daysLate === 0 ? "FAST_PAYER" : `LATE_${val.daysLate}D`}|$${val.netDueUsd.toFixed(2)}_USDC`;

    try {
      let txSig = "";
      if (activeMint !== USDC_MINT && jupiterQuote?.rawQuote) {
        const swapRes = await fetch("/api/swap", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quoteResponse: jupiterQuote.rawQuote,
            userPublicKey: publicKey.toBase58(),
          }),
        });
        const swapJson = await swapRes.json();
        if (!swapRes.ok) throw new Error(swapJson.error || "Jupiter swap build failed");
        const bytes = Uint8Array.from(atob(swapJson.swapTransaction), (c) => c.charCodeAt(0));
        const vtx = VersionedTransaction.deserialize(bytes);
        txSig = await sendTransaction(vtx, connection);
      } else {
        // Direct USDC transfer to freelancer + ProofPay Memo attestation
        const usdcMint = new PublicKey(USDC_MINT);
        const freelancerPk = new PublicKey(inv.freelancerWallet);
        const sourceAta = deriveAta(publicKey, usdcMint);
        const destAta = deriveAta(freelancerPk, usdcMint);
        const rawUsdc = BigInt(Math.max(1, Math.floor(val.netDueUsd * 1e6)));

        const tx = new Transaction();
        tx.add(buildCreateAtaIdempotentIx(publicKey, destAta, freelancerPk, usdcMint));
        tx.add(buildSplTransferIx(sourceAta, destAta, publicKey, rawUsdc));
        tx.add(
          new TransactionInstruction({
            keys: [{ pubkey: publicKey, isSigner: true, isWritable: false }],
            programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
            data: Buffer.from(memoText, "utf8"),
          })
        );
        const latest = await connection.getLatestBlockhash("confirmed");
        tx.recentBlockhash = latest.blockhash;
        tx.feePayer = publicKey;
        txSig = await sendTransaction(tx, connection);
        await connection.confirmTransaction(
          { signature: txSig, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight },
          "confirmed"
        );
      }

      const res = await fetch(`/api/invoices/${encodeURIComponent(inv.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "settle",
          txSig,
          tokenSymbol: safetyReport.symbol,
          amountUsd: val.netDueUsd,
          memoAttestation: memoText,
          clientWallet: publicKey.toBase58(),
        }),
      });
      if (!res.ok) {
        const j = await res.json();
        throw new Error(j.error || "Failed to record settlement");
      }

      setStatusMessage(`Settled on Solana! ProofPay Memo anchored (${txSig.slice(0, 12)}...).`);
      await loadInvoice();
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Settlement cancelled or failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleLockUsdcDeposit() {
    if (!data) return;
    if (!publicKey || !sendTransaction) {
      setStatusMessage("Connect Phantom or Solflare first to lock your USDC Good-Faith Deposit into Escrow.");
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    try {
      const depositUsd = Number(
        ((data.invoice.principalUsd * data.invoice.goodFaithDepositPct) / 100).toFixed(2)
      );
      const rawUsdc = BigInt(Math.max(1, Math.floor(depositUsd * 1e6)));
      const usdcMint = new PublicKey(USDC_MINT);
      const escrowPk = new PublicKey(data.invoice.escrowPublicKey);
      const sourceAta = deriveAta(publicKey, usdcMint);
      const destAta = deriveAta(escrowPk, usdcMint);

      const tx = new Transaction();
      tx.add(buildCreateAtaIdempotentIx(publicKey, destAta, escrowPk, usdcMint));
      tx.add(buildSplTransferIx(sourceAta, destAta, publicKey, rawUsdc));
      // Include 0.002 SOL gas stipend so Escrow can execute automatic release or 100% client refund
      tx.add(
        SystemProgram.transfer({
          fromPubkey: publicKey,
          toPubkey: escrowPk,
          lamports: Math.round(0.002 * LAMPORTS_PER_SOL),
        })
      );
      tx.add(
        new TransactionInstruction({
          keys: [{ pubkey: publicKey, isSigner: true, isWritable: false }],
          programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
          data: Buffer.from(`LateGuard|${data.invoice.id}|USDC_ESCROW|$${depositUsd}_USDC`, "utf8"),
        })
      );

      const latest = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = latest.blockhash;
      tx.feePayer = publicKey;
      const txSig = await sendTransaction(tx, connection);
      setStatusMessage(`Submitted deposit (${txSig.slice(0, 10)}...) — confirming on Solana...`);
      await connection.confirmTransaction(
        { signature: txSig, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight },
        "confirmed"
      );

      const lockRes = await fetch(`/api/invoices/${encodeURIComponent(data.invoice.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "lock_deposit",
          txSig,
          asset: "USDC",
          amountUi: depositUsd,
          clientWallet: publicKey.toBase58(),
        }),
      });
      if (!lockRes.ok) {
        const lockJson = await lockRes.json().catch(() => ({}));
        throw new Error(lockJson.error || "Failed to record confirmed escrow deposit.");
      }
      setStatusMessage(`Locked $${depositUsd.toFixed(2)} USDC (+ 0.002 SOL gas) into Escrow Vault (${txSig.slice(0, 10)}...).`);
      await loadInvoice();
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "USDC escrow deposit cancelled.");
    } finally {
      setBusy(false);
    }
  }

  async function ensureWalletSession(): Promise<boolean> {
    if (!publicKey || !signMessage) {
      setStatusMessage("Connect Phantom or Solflare (with message signing) to verify wallet ownership.");
      return false;
    }
    const wallet = publicKey.toBase58();
    const nonceRes = await fetch(`/api/auth/nonce?wallet=${encodeURIComponent(wallet)}`);
    const nonceJson = await nonceRes.json();
    if (!nonceRes.ok) {
      throw new Error(nonceJson.error || "Failed to start wallet sign-in challenge.");
    }
    if (nonceJson.authenticatedWallet === wallet) {
      return true;
    }
    const msgBytes = new TextEncoder().encode(nonceJson.message);
    const sigBytes = await signMessage(msgBytes);
    let bin = "";
    for (let i = 0; i < sigBytes.length; i++) bin += String.fromCharCode(sigBytes[i]);
    const signatureBase64 = btoa(bin);

    const verifyRes = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        wallet,
        signatureBase64,
        challengeToken: nonceJson.challengeToken,
      }),
    });
    const verifyJson = await verifyRes.json();
    if (!verifyRes.ok) {
      throw new Error(verifyJson.error || "Wallet ownership verification failed.");
    }
    return true;
  }

  async function postContractAction(payload: Record<string, unknown>) {
    if (!data) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      let res = await fetch(`/api/invoices/${encodeURIComponent(data.invoice.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      let json = await res.json();
      if (res.status === 401 && json.error === "WALLET_AUTH_REQUIRED") {
        const verified = await ensureWalletSession();
        if (!verified) return;
        res = await fetch(`/api/invoices/${encodeURIComponent(data.invoice.id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        json = await res.json();
      }
      if (!res.ok) throw new Error(json.message || json.error || "Action failed.");
      setStatusMessage(json.result?.message || json.message || "Contract updated.");
      await loadInvoice();
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  function handleCopyInvoiceUrl() {
    if (typeof window === "undefined") return;
    navigator.clipboard.writeText(`${window.location.origin}/invoice/${id}`);
    setCopiedInvoiceUrl(true);
    setTimeout(() => setCopiedInvoiceUrl(false), 2000);
  }

  function handleCopyBlink() {
    if (typeof window === "undefined") return;
    navigator.clipboard.writeText(`${window.location.origin}/blink/${id}`);
    setCopiedBlink(true);
    setTimeout(() => setCopiedBlink(false), 2000);
  }

  if (loading) {
    return (
      <div className="flex min-h-screen flex-col">
        <TopNav />
        <main className="mx-auto max-w-[1100px] flex-1 px-4 py-16 font-mono text-sm text-inkMuted">
          Loading CoinGecko FX &amp; Solana contract state...
        </main>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex min-h-screen flex-col">
        <TopNav />
        <main className="mx-auto flex w-full max-w-[600px] flex-1 flex-col items-center justify-center px-4 py-16 text-center">
          <div className="w-full rounded-xl border border-borderLedger bg-white p-8 shadow-sm space-y-4">
            <div className="font-mono text-[11px] font-bold uppercase text-overdue">
              CONTRACT UNAVAILABLE
            </div>
            <h1 className="font-serif text-2xl font-bold text-inkPrimary">
              {loadError || `Invoice ${id} not found`}
            </h1>
            <p className="text-[14px] text-inkSecondary">
              Create a new protected Solana invoice or open your ledger to view active contracts.
            </p>
            <div className="flex flex-wrap justify-center gap-3 pt-2">
              <Link
                href="/create"
                className="rounded-lg bg-cobalt px-5 py-2.5 text-[13px] font-semibold text-white hover:bg-cobaltHover"
              >
                + Create Protected Invoice
              </Link>
              <Link
                href="/dashboard"
                className="rounded-lg border border-borderLedger bg-white px-5 py-2.5 text-[13px] font-semibold text-inkPrimary hover:bg-slate-50"
              >
                Open Ledger
              </Link>
            </div>
          </div>
        </main>
        <FooterAttribution />
      </div>
    );
  }

  const { invoice, valuation, liveFxRate, coingeckoEndpoints } = data;
  const isSettled = invoice.status === "settled";
  const isCancelled = invoice.status === "cancelled";
  const isFreelancer = Boolean(publicKey && publicKey.toBase58() === invoice.freelancerWallet);
  const disputeActive = Boolean(
    invoice.disputed &&
      (!invoice.disputeExpiresAtIso || Date.now() < Date.parse(invoice.disputeExpiresAtIso))
  );
  const alreadyReleasedUsd =
    invoice.lateFeeReleasedUsd ?? (invoice.lateFeeReleased ? invoice.lateFeeReleasedUsdc ?? 0 : 0);
  const remainingLateFeeUsd = Math.max(0, Number((valuation.lateFeeUsd - alreadyReleasedUsd).toFixed(2)));
  const depositTargetUsd = Number(
    ((invoice.principalUsd * invoice.goodFaithDepositPct) / 100).toFixed(2)
  );

  return (
    <div className="flex min-h-screen flex-col">
      <TopNav />

      <main className="mx-auto w-full max-w-[1160px] flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8 space-y-6">
        {/* Top Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/dashboard" className="font-mono text-[12px] font-semibold text-cobalt hover:underline">
            ← Back to Ledger
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleCopyBlink}
              className="inline-flex items-center gap-1.5 rounded-lg border border-borderLedger bg-white px-3 py-2 font-mono text-[12px] font-semibold text-inkPrimary hover:bg-slate-50"
            >
              <Copy className="h-3.5 w-3.5" />
              {copiedBlink ? "Copied!" : "Copy Blink"}
            </button>
            <Link
              href={`/blink/${invoice.id}`}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 font-mono text-[12px] font-semibold text-white hover:bg-slate-800"
            >
              <Zap className="h-3.5 w-3.5 text-amber-400" />
              Live Blink
            </Link>
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-12 items-start">
          {/* Left: Clean Contract Statement */}
          <section className="lg:col-span-7 rounded-xl border border-borderLedger bg-white p-5 sm:p-8 shadow-sm space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-borderSoft pb-5">
              <div className="min-w-0">
                <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-inkMuted">
                  {invoice.id} · {invoice.delayVisibility.toUpperCase()} LOG
                </div>
                <h1 className="mt-1 font-serif text-2xl font-bold text-inkPrimary sm:text-3xl break-words">
                  {invoice.deliverable}
                </h1>
                <div className="mt-2 text-[13px] text-inkSecondary">
                  <strong className="text-inkPrimary">{invoice.freelancerName}</strong> →{" "}
                  <strong className="text-inkPrimary">{invoice.clientName}</strong>
                </div>
              </div>

              <div
                className={`rounded-lg border px-3 py-2 text-right font-mono shrink-0 ${
                  isSettled
                    ? "border-settled bg-emerald-50 text-settled"
                    : isCancelled
                      ? "border-slate-300 bg-slate-100 text-slate-600"
                      : invoice.disputed
                        ? "border-amber-400 bg-amber-50 text-caution"
                        : valuation.isOverdue
                          ? "border-overdue bg-red-50 text-overdue"
                          : "border-cobalt bg-blue-50 text-cobalt"
                }`}
              >
                <div className="text-[11px] font-bold uppercase">
                  {isSettled
                    ? valuation.reliabilityBadge === "FAST_PAYER"
                      ? "✓ FAST PAYER"
                      : "SETTLED LATE"
                    : isCancelled
                      ? "CANCELLED"
                      : invoice.disputed
                        ? "DISPUTE PAUSED"
                        : valuation.isOverdue
                          ? `OVERDUE · ${valuation.daysLate}D`
                          : `DUE IN ${valuation.daysUntilDue}D`}
                </div>
                <div className="text-[11px] opacity-80">
                  Due {new Date(invoice.dueDateIso).toLocaleDateString()}
                </div>
              </div>
            </div>

            {/* Two-Sided Status Pills */}
            <div className="flex flex-wrap gap-2 font-mono text-[11px]">
              <span
                className={`rounded-md border px-2.5 py-1 font-semibold ${
                  invoice.workDelivered
                    ? "border-emerald-200 bg-emerald-50 text-settled"
                    : "border-borderSoft bg-slate-50 text-inkSecondary"
                }`}
              >
                {invoice.workDelivered ? "✓ Deliverable Submitted" : "1. Awaiting Delivery"}
              </span>
              <span
                className={`rounded-md border px-2.5 py-1 font-semibold ${
                  invoice.depositLocked
                    ? "border-blue-200 bg-blue-50 text-cobalt"
                    : "border-borderSoft bg-slate-50 text-inkSecondary"
                }`}
              >
                {invoice.depositLocked
                  ? `✓ $${(invoice.depositAmountUi ?? depositTargetUsd).toFixed(2)} ${invoice.depositAsset ?? "USDC"} Locked`
                  : `2. ${invoice.goodFaithDepositPct}% USDC Escrow Optional`}
              </span>
              {invoice.disputed && (
                <span className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 font-semibold text-caution">
                  ⏸ Slashing Paused (Dispute)
                </span>
              )}
            </div>

            {/* Line-Item Ledger */}
            <div className="space-y-2.5 font-mono text-[13px]">
              <div className="flex justify-between gap-2 py-1">
                <span className="text-inkSecondary">Principal</span>
                <span className="font-semibold text-inkPrimary text-right">
                  ${invoice.principalUsd.toFixed(2)} USDC ({formatFiat(valuation.principalLocal, invoice.freelancerCurrency)})
                </span>
              </div>

              <div className="flex justify-between gap-2 py-1">
                <span className="text-inkSecondary">
                  Late Fee ({valuation.appliedLateFeePct}% tier)
                </span>
                <span className={valuation.lateFeeUsd > 0 ? "font-bold text-overdue" : "text-inkMuted"}>
                  +${valuation.lateFeeUsd.toFixed(2)} USDC
                </span>
              </div>

              {valuation.depositUsd > 0 && (
                <div className="flex justify-between gap-2 py-1 text-settled">
                  <span>USDC Escrow Credit ({invoice.goodFaithDepositPct}%)</span>
                  <span className="font-semibold">-${valuation.depositUsd.toFixed(2)} USDC</span>
                </div>
              )}

              <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-borderLedger pt-4">
                <span className="font-sans text-[15px] font-bold text-inkPrimary">Net Due Now</span>
                <div className="text-right">
                  <div className="text-2xl font-extrabold text-inkPrimary">
                    ${valuation.netDueUsd.toFixed(2)} USDC
                  </div>
                  <div className="text-[12px] text-inkMuted">
                    ≈ {formatFiat(valuation.netDueLocal, invoice.freelancerCurrency)} · CoinGecko FX: $1 ={" "}
                    {formatFiat(liveFxRate, invoice.freelancerCurrency)}
                  </div>
                </div>
              </div>
            </div>

            {/* CoinGecko FX Delay Cost */}
            {valuation.isOverdue && !isSettled && !isCancelled && invoice.freelancerCurrency !== "USD" && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-1">
                <div className="flex items-center gap-2 font-mono text-[11px] font-bold uppercase text-caution">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  CoinGecko FX Delay Cost ({invoice.freelancerCurrency})
                </div>
                <p className="text-[13px] text-slate-800">
                  Over <strong>{valuation.daysLate} late days</strong>, {invoice.freelancerCurrency}/USD shifted{" "}
                  <strong>{valuation.fxDriftPct > 0 ? `+${valuation.fxDriftPct}%` : `${valuation.fxDriftPct}%`}</strong>{" "}
                  — a local purchasing-power impact of{" "}
                  <strong>{formatFiat(valuation.fxDelayCostLocal, invoice.freelancerCurrency)}</strong>.
                </p>
              </div>
            )}

            {/* Tiered Late-Fee Schedule */}
            <div className="rounded-lg border border-borderSoft bg-slate-50 p-4 space-y-2">
              <div className="font-mono text-[11px] font-bold uppercase text-inkMuted">
                Pre-Agreed Late-Fee Tiers
              </div>
              <div className="flex flex-wrap gap-2">
                {invoice.tiers.map((t) => {
                  const active = valuation.appliedLateFeePct === t.feePct && valuation.daysLate >= t.afterDays;
                  return (
                    <span
                      key={t.afterDays}
                      className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-semibold ${
                        active
                          ? "border-overdue bg-red-50 text-overdue"
                          : "border-borderSoft bg-white text-inkSecondary"
                      }`}
                    >
                      Day {t.afterDays}+ → +{t.feePct}%
                    </span>
                  );
                })}
              </div>
            </div>

            <div className="border-t border-borderSoft pt-3 font-mono text-[11px] text-inkMuted break-all">
              Data via{" "}
              <a
                href="https://www.coingecko.com/en/api?utm_source=lateguard&utm_medium=referral"
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-cobalt hover:underline"
              >
                CoinGecko API
              </a>
              : {coingeckoEndpoints.join(" · ")}
            </div>
          </section>

          {/* Right: Clean 2-Tab Action Desk (Zero Jampacking) */}
          <section className="lg:col-span-5">
            {isSettled ? (
              <div className="rounded-xl border border-settled bg-emerald-50/70 p-6 space-y-4">
                <div className="flex items-center gap-2 text-settled">
                  <CheckCircle2 className="h-6 w-6" />
                  <h2 className="text-lg font-bold">Settled &amp; Attested on Solana</h2>
                </div>
                <div className="space-y-2 font-mono text-[12px] text-slate-800">
                  <div>
                    <strong>Paid:</strong> ${(invoice.settledAmountUsd ?? valuation.netDueUsd).toFixed(2)} via{" "}
                    {invoice.settledTokenSymbol ?? "USDC"}
                  </div>
                  <div className="break-all rounded bg-white p-2.5 border border-emerald-200 text-[11px]">
                    <strong>Memo:</strong> {invoice.memoAttestation}
                  </div>
                  {invoice.settledTxSig && (
                    <a
                      href={`https://solscan.io/tx/${invoice.settledTxSig}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 font-semibold text-settled underline"
                    >
                      Inspect Client Payment on Solscan <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                  {invoice.escrowSettlementTxSig && (
                    <div>
                      <a
                        href={`https://solscan.io/tx/${invoice.escrowSettlementTxSig}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 font-semibold text-cobalt underline"
                      >
                        Inspect Escrow Release to Freelancer <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  )}
                </div>
              </div>
            ) : isCancelled ? (
              <div className="rounded-xl border border-slate-300 bg-white p-6 space-y-3">
                <div className="flex items-center gap-2 text-slate-700">
                  <RotateCcw className="h-5 w-5" />
                  <h2 className="text-lg font-bold">Contract Cancelled</h2>
                </div>
                <p className="text-[13px] text-inkSecondary">
                  This invoice was cancelled by mutual agreement. Any locked USDC escrow deposit was
                  refunded directly to the client&apos;s Solana wallet.
                </p>
                {invoice.refundTxSig && (
                  <a
                    href={`https://solscan.io/tx/${invoice.refundTxSig}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 font-mono text-[12px] font-semibold text-cobalt underline"
                  >
                    View Escrow Refund on Solscan <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>
            ) : isFreelancer ? (
              /* FREELANCER VIEW: Never show "Settle Invoice" payment tab to the creator! */
              <div className="rounded-xl border border-borderLedger bg-white shadow-sm overflow-hidden">
                <div className="flex items-center justify-between border-b border-borderLedger bg-slate-50 px-5 py-3.5 font-mono text-[12px] font-semibold">
                  <span className="text-inkPrimary uppercase">Freelancer Control Panel</span>
                  <span className="text-cobalt">${data.escrowBalances.usdc.toFixed(2)} USDC in Escrow</span>
                </div>

                <div className="p-5 sm:p-6 space-y-4">
                  {/* Share Link With Client */}
                  <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-4 space-y-2.5">
                    <div className="font-mono text-[11px] font-bold uppercase text-cobalt">
                      Send To Client ({invoice.clientName})
                    </div>
                    <p className="text-[12px] text-inkSecondary">
                      Share this invoice or Blink link with your client so they can lock their USDC
                      deposit or settle in any CoinGecko-verified Solana token.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={handleCopyInvoiceUrl}
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-cobalt px-3 py-2 font-mono text-[11px] font-semibold text-white hover:bg-cobaltHover"
                      >
                        <Copy className="h-3.5 w-3.5" />
                        {copiedInvoiceUrl ? "Copied Link!" : "Copy Invoice Link"}
                      </button>
                      <button
                        type="button"
                        onClick={handleCopyBlink}
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-borderLedger bg-white px-3 py-2 font-mono text-[11px] font-semibold text-inkPrimary hover:bg-slate-50"
                      >
                        <Zap className="h-3.5 w-3.5 text-amber-500" />
                        {copiedBlink ? "Copied Blink!" : "Copy Blink"}
                      </button>
                    </div>
                  </div>

                  {/* Escrow Vault Details */}
                  <div className="rounded-lg border border-borderSoft bg-slate-50 p-3.5 space-y-1.5 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-bold uppercase text-inkPrimary">Escrow Vault</span>
                      <span className="text-inkMuted">
                        Bound to {invoice.freelancerWallet.slice(0, 6)}…{invoice.freelancerWallet.slice(-4)}
                      </span>
                    </div>
                    <div className="break-all text-inkMuted">{invoice.escrowPublicKey}</div>
                  </div>

                  {/* Deliverable Submission */}
                  <div className="rounded-lg border border-borderSoft p-4 space-y-2.5">
                    <div className="flex items-center justify-between font-mono text-[11px]">
                      <span className="font-bold uppercase text-inkPrimary">Deliverable Status</span>
                      <span className={invoice.workDelivered ? "font-bold text-settled" : "text-inkMuted"}>
                        {invoice.workDelivered ? "DELIVERED" : "PENDING"}
                      </span>
                    </div>
                    {invoice.workDelivered ? (
                      <p className="text-[12px] text-inkSecondary">
                        {invoice.deliveryNote || "Work marked delivered — overdue late-fee protection is armed."}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        <input
                          value={deliveryNote}
                          onChange={(e) => setDeliveryNote(e.target.value)}
                          placeholder="Deliverable URL or note (GitHub PR, Figma...)"
                          className="w-full rounded-lg border border-borderLedger px-3 py-2 text-[12px] focus:border-cobalt focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postContractAction({
                              action: "mark_delivered",
                              deliveryNote,
                            })
                          }
                          className="w-full rounded-lg bg-slate-900 px-3 py-2.5 text-[12px] font-semibold text-white hover:bg-slate-800"
                        >
                          Mark Deliverable Submitted
                        </button>
                      </div>
                    )}
                  </div>

                  {valuation.isOverdue && valuation.lateFeeUsd > 0 && !invoice.lateFeeReleased && (
                    <button
                      type="button"
                      disabled={busy || invoice.disputed || !invoice.workDelivered}
                      onClick={() => postContractAction({ action: "release_late_fee" })}
                      className="w-full rounded-lg border border-red-300 bg-red-50 px-4 py-2.5 text-[12px] font-bold text-overdue hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {invoice.disputed
                        ? "Paused — Active Client Dispute"
                        : !invoice.workDelivered
                          ? "Mark Deliverable Submitted First"
                          : `Release +$${valuation.lateFeeUsd.toFixed(2)} USDC Late Fee`}
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      postContractAction({
                        action: "cancel_refund",
                        clientWallet: invoice.clientWallet,
                      })
                    }
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-borderLedger bg-white px-4 py-2 text-[12px] font-semibold text-inkSecondary hover:bg-slate-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Cancel Invoice &amp; Refund 100% of Escrow to Client
                  </button>

                  {invoice.delayRecord && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[12px] text-slate-800 space-y-1">
                      <div className="font-mono text-[10px] font-bold uppercase text-caution">
                        {invoice.delayRecord.visibility.toUpperCase()} DELAY LOG · {invoice.delayRecord.daysLate}D LATE
                      </div>
                      <div>{invoice.delayRecord.note}</div>
                    </div>
                  )}

                  {statusMessage && (
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-[12px] text-inkPrimary">
                      {statusMessage}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              /* CLIENT VIEW: 2-Tab Desk (Settle Invoice | Escrow & Protections) */
              <div className="rounded-xl border border-borderLedger bg-white shadow-sm overflow-hidden">
                {/* Clean 2-Tab Switcher */}
                <div className="grid grid-cols-2 border-b border-borderLedger bg-slate-50 font-mono text-[12px] font-semibold">
                  <button
                    type="button"
                    onClick={() => setActiveTab("pay")}
                    className={`py-3.5 text-center transition ${
                      activeTab === "pay"
                        ? "bg-white text-cobalt border-b-2 border-cobalt"
                        : "text-inkMuted hover:text-inkPrimary"
                    }`}
                  >
                    Settle Invoice
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab("escrow")}
                    className={`py-3.5 text-center transition ${
                      activeTab === "escrow"
                        ? "bg-white text-cobalt border-b-2 border-cobalt"
                        : "text-inkMuted hover:text-inkPrimary"
                    }`}
                  >
                    Escrow &amp; Protections
                  </button>
                </div>

                <div className="p-5 sm:p-6 space-y-5">
                  {activeTab === "pay" ? (
                    <>
                      <div>
                        <div className="font-mono text-[11px] font-bold uppercase text-cobalt">
                          CoinGecko Liquidity Safety Gate
                        </div>
                        <p className="mt-1 text-[13px] text-inkSecondary">
                          Pay with any CoinGecko-verified Solana token — auto-swapped to USDC via Jupiter.
                        </p>
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        {PAYMENT_TOKENS.map((tok) => {
                          const active = activeMint === tok.mint;
                          return (
                            <button
                              key={tok.mint}
                              type="button"
                              onClick={() => {
                                setSelectedMint(tok.mint);
                                setCustomMint("");
                              }}
                              className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-[12px] font-semibold transition ${
                                active
                                  ? "border-cobalt bg-blue-50 text-cobalt"
                                  : "border-borderSoft bg-white text-inkPrimary hover:bg-slate-50"
                              }`}
                            >
                              <img src={tok.logoUrl} alt={tok.symbol} className="h-4 w-4 rounded-full" />
                              <span>{tok.symbol}</span>
                            </button>
                          );
                        })}
                      </div>

                      <input
                        value={customMint}
                        onChange={(e) => setCustomMint(e.target.value)}
                        placeholder="Or paste custom SPL mint address..."
                        className="w-full rounded-lg border border-borderLedger px-3 py-2 font-mono text-[12px] focus:border-cobalt focus:outline-none"
                      />

                      <div
                        className={`rounded-lg border p-4 space-y-2 ${
                          safetyReport?.safetyStatus === "BLOCKED"
                            ? "border-red-300 bg-red-50"
                            : safetyReport?.safetyStatus === "CAUTION"
                              ? "border-amber-300 bg-amber-50"
                              : "border-emerald-200 bg-emerald-50/60"
                        }`}
                      >
                        <div className="flex items-center justify-between font-mono text-[11px] font-bold uppercase">
                          <span className="inline-flex items-center gap-1.5">
                            {safetyReport?.safetyStatus === "BLOCKED" ? (
                              <ShieldAlert className="h-4 w-4 text-overdue" />
                            ) : (
                              <ShieldCheck className="h-4 w-4 text-settled" />
                            )}
                            {checkingToken
                              ? "Checking CoinGecko Pools..."
                              : `SAFETY: ${safetyReport?.safetyStatus ?? "READY"}`}
                          </span>
                          {safetyReport && <span className="text-inkMuted">{safetyReport.topDex}</span>}
                        </div>

                        {safetyReport && (
                          <>
                            <p className="text-[12px] text-slate-800">{safetyReport.safetyReason}</p>
                            <div className="grid grid-cols-2 gap-2 pt-1 font-mono text-[11px]">
                              <div className="rounded bg-white/85 p-2">
                                <div className="text-inkMuted">Amount Due</div>
                                <div className="font-bold text-inkPrimary">
                                  {safetyReport.requiredTokenAmount.toLocaleString()} {safetyReport.symbol}
                                </div>
                              </div>
                              <div className="rounded bg-white/85 p-2">
                                <div className="text-inkMuted">Pool TVL</div>
                                <div className="font-bold text-inkPrimary">
                                  ${Math.round(safetyReport.liquidityUsd).toLocaleString()}
                                </div>
                              </div>
                            </div>
                            {jupiterQuote && (
                              <div className="font-mono text-[11px] text-inkSecondary">
                                Jupiter: <strong>{jupiterQuote.routeLabel}</strong> ({jupiterQuote.priceImpactPct}% impact) →{" "}
                                <strong>${jupiterQuote.outAmountUsdc} USDC</strong>
                              </div>
                            )}
                          </>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={busy || checkingToken || safetyReport?.safetyStatus === "BLOCKED"}
                        onClick={handleSettleOnChain}
                        className="w-full rounded-lg bg-cobalt px-5 py-3 text-[14px] font-semibold text-white hover:bg-cobaltHover disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busy
                          ? "Settling on Solana..."
                          : safetyReport?.safetyStatus === "BLOCKED"
                            ? "Blocked — Illiquid Token"
                            : `Settle $${valuation.netDueUsd.toFixed(2)} via ${safetyReport?.symbol ?? "USDC"}`}
                      </button>
                    </>
                  ) : (
                    /* Clean Tab 2: Role-Gated Two-Sided USDC Escrow */
                    <div className="space-y-4">
                      {/* Role Banner + Bound Escrow Summary */}
                      <div className="rounded-lg border border-borderSoft bg-slate-50 p-3.5 space-y-2 font-mono text-[12px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold uppercase text-[11px] text-inkPrimary">
                            {isFreelancer ? "Freelancer View (Creator)" : "Client View (Payer)"}
                          </span>
                          <span className="font-bold text-cobalt">
                            ${data.escrowBalances.usdc.toFixed(2)} USDC locked
                          </span>
                        </div>
                        <div className="break-all text-[11px] text-inkMuted">
                          Escrow: {invoice.escrowPublicKey}
                        </div>
                        <div className="border-t border-borderSoft pt-2 font-sans text-[11px] text-inkSecondary leading-relaxed">
                          Bound to freelancer{" "}
                          <span className="font-mono text-inkPrimary">
                            {invoice.freelancerWallet.slice(0, 6)}…{invoice.freelancerWallet.slice(-4)}
                          </span>
                          . On final settlement, locked USDC auto-releases to the freelancer; on cancellation, 100% refunds to the client.
                        </div>
                      </div>

                      {isFreelancer ? (
                        /* FREELANCER-ONLY CONTROLS */
                        <div className="space-y-3">
                          <div className="rounded-lg border border-borderSoft p-3.5 space-y-2.5">
                            <div className="flex items-center justify-between font-mono text-[11px]">
                              <span className="font-bold uppercase text-inkPrimary">
                                Deliverable Status
                              </span>
                              <span className={invoice.workDelivered ? "font-bold text-settled" : "text-inkMuted"}>
                                {invoice.workDelivered ? "DELIVERED" : "PENDING"}
                              </span>
                            </div>
                            {invoice.workDelivered ? (
                              <p className="text-[12px] text-inkSecondary">
                                {invoice.deliveryNote || "Work marked delivered — overdue protection armed."}
                              </p>
                            ) : (
                              <div className="space-y-2">
                                <input
                                  value={deliveryNote}
                                  onChange={(e) => setDeliveryNote(e.target.value)}
                                  placeholder="Deliverable URL or note (GitHub PR, Figma...)"
                                  className="w-full rounded-lg border border-borderLedger px-3 py-1.5 text-[12px] focus:border-cobalt focus:outline-none"
                                />
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    postContractAction({
                                      action: "mark_delivered",
                                      deliveryNote,
                                    })
                                  }
                                  className="w-full rounded-lg bg-cobalt px-3 py-2 text-[12px] font-semibold text-white hover:bg-cobaltHover"
                                >
                                  Mark Deliverable Submitted
                                </button>
                              </div>
                            )}
                          </div>

                          {valuation.isOverdue && remainingLateFeeUsd > 0.01 && (
                            <button
                              type="button"
                              disabled={busy || disputeActive || !invoice.workDelivered}
                              onClick={() => postContractAction({ action: "release_late_fee" })}
                              className="w-full rounded-lg border border-red-300 bg-red-50 px-4 py-2.5 text-[12px] font-bold text-overdue hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {disputeActive
                                ? "Paused — Active 72h Client Dispute"
                                : !invoice.workDelivered
                                  ? "Mark Deliverable Submitted First"
                                  : `Release +$${remainingLateFeeUsd.toFixed(2)} USDC Late-Fee Delta`}
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              postContractAction({
                                action: "cancel_refund",
                                clientWallet: invoice.clientWallet,
                              })
                            }
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-borderLedger bg-white px-4 py-2 text-[12px] font-semibold text-inkSecondary hover:bg-slate-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            Cancel Invoice &amp; Refund 100% of Escrow to Client
                          </button>
                        </div>
                      ) : (
                        /* CLIENT-ONLY CONTROLS */
                        <div className="space-y-3">
                          {!invoice.depositLocked && invoice.goodFaithDepositPct > 0 && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={handleLockUsdcDeposit}
                              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-cobalt px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-cobaltHover disabled:opacity-50"
                            >
                              <Lock className="h-3.5 w-3.5" />
                              Lock {invoice.goodFaithDepositPct}% Deposit (${depositTargetUsd.toFixed(2)} USDC + 0.002 SOL gas)
                            </button>
                          )}

                          <div className="rounded-lg border border-borderSoft p-3.5 space-y-2.5">
                            <div className="flex items-center justify-between font-mono text-[11px]">
                              <span className="font-bold uppercase text-inkPrimary">
                                Client Dispute Protection (72h Max)
                              </span>
                              <span className={disputeActive ? "font-bold text-caution" : "text-inkMuted"}>
                                {disputeActive ? "PAUSED (72H)" : invoice.disputeUsed ? "WINDOW USED" : "AVAILABLE"}
                              </span>
                            </div>
                            {disputeActive ? (
                              <div className="space-y-2">
                                <p className="text-[12px] text-amber-900">{invoice.disputeReason}</p>
                                {invoice.disputeExpiresAtIso && (
                                  <p className="font-mono text-[10px] text-inkMuted">
                                    Auto-resumes: {new Date(invoice.disputeExpiresAtIso).toLocaleString()}
                                  </p>
                                )}
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    postContractAction({ action: "toggle_dispute", disputed: false })
                                  }
                                  className="w-full rounded-lg border border-borderLedger bg-white px-3 py-2 text-[12px] font-semibold text-inkPrimary hover:bg-slate-50"
                                >
                                  Resolve &amp; Lift Dispute Pause
                                </button>
                              </div>
                            ) : invoice.disputeUsed ? (
                              <p className="text-[12px] text-inkMuted">
                                The one-time 72h Dispute Pause has already been used and logged on ProofPay. Normal enforcement applies.
                              </p>
                            ) : (
                              <div className="space-y-2">
                                <p className="text-[11px] text-inkMuted">
                                  One-time 72h review pause allowed before the due date (or within 48h of delivery). Logged publicly on ProofPay.
                                </p>
                                <input
                                  value={disputeReason}
                                  onChange={(e) => setDisputeReason(e.target.value)}
                                  placeholder="Specific reason (min 10 chars, e.g. revisions requested on milestone)"
                                  className="w-full rounded-lg border border-borderLedger px-3 py-1.5 text-[12px] focus:border-cobalt focus:outline-none"
                                />
                                <button
                                  type="button"
                                  disabled={busy || disputeReason.trim().length < 10}
                                  onClick={() =>
                                    postContractAction({
                                      action: "toggle_dispute",
                                      disputed: true,
                                      disputeReason,
                                      clientWallet: publicKey?.toBase58(),
                                    })
                                  }
                                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[12px] font-semibold text-caution hover:bg-amber-100 disabled:opacity-50"
                                >
                                  <PauseCircle className="h-3.5 w-3.5" />
                                  Open One-Time 72h Dispute Pause
                                </button>
                              </div>
                            )}
                          </div>

                          <p className="text-[11px] text-inkMuted text-center">
                            Are you the freelancer? Connect your payout wallet in the top bar to mark work delivered or cancel.
                          </p>
                        </div>
                      )}

                      {invoice.delayRecord && (
                        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[12px] text-slate-800 space-y-1">
                          <div className="font-mono text-[10px] font-bold uppercase text-caution">
                            {invoice.delayRecord.visibility.toUpperCase()} DELAY LOG · {invoice.delayRecord.daysLate}D LATE
                          </div>
                          <div>{invoice.delayRecord.note}</div>
                          {invoice.delayRecord.releaseTxSig && (
                            <a
                              href={`https://solscan.io/tx/${invoice.delayRecord.releaseTxSig}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-cobalt underline"
                            >
                              View Auto-Release Tx <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {statusMessage && (
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-[12px] text-inkPrimary">
                      {statusMessage}
                    </div>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      <FooterAttribution />
    </div>
  );
}
