"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { useWallet } from "@solana/wallet-adapter-react";
import { ShieldCheck, ArrowRight } from "lucide-react";
import { TopNav } from "@/components/layout/TopNav";
import { FooterAttribution } from "@/components/layout/FooterAttribution";
import { FIAT_CURRENCIES } from "@/lib/catalog";

export default function CreateInvoicePage() {
  const router = useRouter();
  const { publicKey } = useWallet();

  const [freelancerName, setFreelancerName] = useState("");
  const [clientName, setClientName] = useState("");
  const [clientEmail, setClientEmail] = useState("");
  const [deliverable, setDeliverable] = useState("");
  const [principalUsd, setPrincipalUsd] = useState("");
  const [freelancerCurrency, setFreelancerCurrency] = useState("NGN");
  const [dueOffsetDays, setDueOffsetDays] = useState("7");
  const [depositPct, setDepositPct] = useState("10");
  const [delayVisibility, setDelayVisibility] = useState<"public" | "private">("public");
  const [tier1Pct, setTier1Pct] = useState("2");
  const [tier2Pct, setTier2Pct] = useState("5");
  const [tier3Pct, setTier3Pct] = useState("10");
  const [recipientWallet, setRecipientWallet] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const offset = Number(dueOffsetDays);
      const dueDateIso = new Date(Date.now() + offset * 86400_000).toISOString();
      const res = await fetch("/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          freelancerName,
          freelancerWallet: recipientWallet.trim() || publicKey?.toBase58() || undefined,
          clientName,
          clientEmail,
          deliverable,
          principalUsd: Number(principalUsd),
          freelancerCurrency,
          dueDateIso,
          goodFaithDepositPct: Number(depositPct),
          delayVisibility,
          tiers: [
            { afterDays: 3, feePct: Number(tier1Pct) },
            { afterDays: 7, feePct: Number(tier2Pct) },
            { afterDays: 14, feePct: Number(tier3Pct) },
          ],
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not create invoice");
      router.push(`/invoice/${json.invoice.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create invoice");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <TopNav />
      <main className="mx-auto w-full max-w-[880px] flex-1 px-4 py-10 sm:px-6">
        <div className="mb-8">
          <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-cobalt">
            NEW PROTECTED CONTRACT
          </div>
          <h1 className="mt-1 font-serif text-3xl font-bold text-inkPrimary">
            Create a LateGuard Solana Invoice
          </h1>
          <p className="mt-2 text-[14px] text-inkSecondary">
            Generates a live payment page + dynamic Solana Blink that automatically calculates
            accrued late fees and CoinGecko local-currency FX delay costs.
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-borderLedger bg-white p-6 shadow-sm sm:p-8 space-y-6"
        >
          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Your Name / Studio
              </label>
              <input
                value={freelancerName}
                onChange={(e) => setFreelancerName(e.target.value)}
                required
                className="mt-1.5 w-full rounded-lg border border-borderLedger px-3.5 py-2.5 text-[14px] focus:border-cobalt focus:outline-none"
              />
            </div>
            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Client / Company Name
              </label>
              <input
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                required
                className="mt-1.5 w-full rounded-lg border border-borderLedger px-3.5 py-2.5 text-[14px] focus:border-cobalt focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
              Deliverable / Scope of Work
            </label>
            <input
              value={deliverable}
              onChange={(e) => setDeliverable(e.target.value)}
              required
              className="mt-1.5 w-full rounded-lg border border-borderLedger px-3.5 py-2.5 text-[14px] focus:border-cobalt focus:outline-none"
            />
          </div>

          <div className="grid gap-5 sm:grid-cols-3">
            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Invoice Amount (USD)
              </label>
              <input
                type="number"
                min="5"
                step="1"
                value={principalUsd}
                onChange={(e) => setPrincipalUsd(e.target.value)}
                required
                className="mt-1.5 w-full rounded-lg border border-borderLedger px-3.5 py-2.5 font-mono text-[14px] font-semibold focus:border-cobalt focus:outline-none"
              />
            </div>

            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Your Local Currency (CoinGecko FX)
              </label>
              <select
                value={freelancerCurrency}
                onChange={(e) => setFreelancerCurrency(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-borderLedger bg-white px-3.5 py-2.5 text-[14px] focus:border-cobalt focus:outline-none"
              >
                {FIAT_CURRENCIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} ({c.symbol}) — {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Due Term (or Demo Overdue)
              </label>
              <select
                value={dueOffsetDays}
                onChange={(e) => setDueOffsetDays(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-borderLedger bg-white px-3.5 py-2.5 text-[14px] focus:border-cobalt focus:outline-none"
              >
                <option value="7">Due in 7 days (Standard)</option>
                <option value="14">Due in 14 days (Net-14)</option>
                <option value="3">Due in 3 days</option>
                <option value="-5">Demo: 5 days overdue (+2% fee)</option>
                <option value="-10">Demo: 10 days overdue (+5% fee)</option>
                <option value="-16">Demo: 16 days overdue (+10% fee)</option>
              </select>
            </div>
          </div>

          {/* Late Fee Escalation Schedule */}
          <div className="rounded-lg border border-borderSoft bg-slate-50 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-inkPrimary">
                Pre-Agreed Late-Fee Escalation Schedule
              </span>
              <span className="font-mono text-[11px] text-inkMuted">
                Auto-applied on invoice &amp; Solana Blink
              </span>
            </div>
            <div className="grid gap-4 sm:grid-cols-4">
              <div>
                <label className="block text-[12px] text-inkSecondary">After 3 days (%)</label>
                <input
                  type="number"
                  min="0"
                  max="25"
                  value={tier1Pct}
                  onChange={(e) => setTier1Pct(e.target.value)}
                  className="mt-1 w-full rounded border border-borderLedger bg-white px-3 py-1.5 font-mono text-[13px]"
                />
              </div>
              <div>
                <label className="block text-[12px] text-inkSecondary">After 7 days (%)</label>
                <input
                  type="number"
                  min="0"
                  max="25"
                  value={tier2Pct}
                  onChange={(e) => setTier2Pct(e.target.value)}
                  className="mt-1 w-full rounded border border-borderLedger bg-white px-3 py-1.5 font-mono text-[13px]"
                />
              </div>
              <div>
                <label className="block text-[12px] text-inkSecondary">After 14 days (%)</label>
                <input
                  type="number"
                  min="0"
                  max="30"
                  value={tier3Pct}
                  onChange={(e) => setTier3Pct(e.target.value)}
                  className="mt-1 w-full rounded border border-borderLedger bg-white px-3 py-1.5 font-mono text-[13px]"
                />
              </div>
              <div>
                <label className="block text-[12px] text-inkSecondary">Good-Faith Deposit (%)</label>
                <input
                  type="number"
                  min="0"
                  max="50"
                  value={depositPct}
                  onChange={(e) => setDepositPct(e.target.value)}
                  className="mt-1 w-full rounded border border-borderLedger bg-white px-3 py-1.5 font-mono text-[13px]"
                />
              </div>
            </div>
          </div>

          {/* Public vs Private Delay Recording */}
          <div className="rounded-lg border border-borderSoft bg-slate-50 p-4 space-y-2.5">
            <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-inkPrimary">
              Late-Payment Delay Recording Mode
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setDelayVisibility("public")}
                className={`rounded-lg border p-3 text-left transition ${
                  delayVisibility === "public"
                    ? "border-cobalt bg-blue-50 text-inkPrimary"
                    : "border-borderSoft bg-white text-inkSecondary"
                }`}
              >
                <div className="font-mono text-[12px] font-bold">PUBLIC (Solana Memo)</div>
                <div className="mt-0.5 text-[12px]">
                  Records late-fee release &amp; delay publicly on Solana Memo (verifiable on Solscan).
                </div>
              </button>
              <button
                type="button"
                onClick={() => setDelayVisibility("private")}
                className={`rounded-lg border p-3 text-left transition ${
                  delayVisibility === "private"
                    ? "border-cobalt bg-blue-50 text-inkPrimary"
                    : "border-borderSoft bg-white text-inkSecondary"
                }`}
              >
                <div className="font-mono text-[12px] font-bold">PRIVATE (Client-Friendly)</div>
                <div className="mt-0.5 text-[12px]">
                  Auto-releases late fee silently without publishing a public on-chain delay Memo.
                </div>
              </button>
            </div>
          </div>

          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Recipient Solana Wallet (USDC Settlement)
              </label>
              <input
                value={recipientWallet}
                onChange={(e) => setRecipientWallet(e.target.value)}
                placeholder={publicKey ? publicKey.toBase58() : "Connected wallet or paste Solana address"}
                className="mt-1.5 w-full rounded-lg border border-borderLedger px-3.5 py-2.5 font-mono text-[12px] focus:border-cobalt focus:outline-none"
              />
            </div>
            <div>
              <label className="block font-mono text-[11px] font-bold uppercase text-inkMuted">
                Client Billing Email (Optional)
              </label>
              <input
                type="email"
                value={clientEmail}
                onChange={(e) => setClientEmail(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-borderLedger px-3.5 py-2.5 text-[14px] focus:border-cobalt focus:outline-none"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-overdue">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-cobalt px-6 py-3.5 text-[14px] font-semibold text-white hover:bg-cobaltHover disabled:opacity-60"
          >
            <ShieldCheck className="h-4 w-4" />
            {submitting ? "Generating Protected Invoice..." : "Generate Live Invoice & Solana Blink"}
            <ArrowRight className="h-4 w-4" />
          </button>
        </form>
      </main>
      <FooterAttribution />
    </div>
  );
}
