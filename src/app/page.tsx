"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { TopNav } from "@/components/layout/TopNav";
import { FooterAttribution } from "@/components/layout/FooterAttribution";
import { formatFiat } from "@/lib/catalog";
import type { PublicLedgerSummary } from "@/lib/store";
import type { InvoiceValuation } from "@/lib/late-fee";

interface EnrichedItem {
  invoice: PublicLedgerSummary;
  valuation: InvoiceValuation;
  liveFxRate: number;
}

const CAPABILITIES = [
  {
    step: "01",
    label: "Two-Sided Protection",
    title: "USDC Escrow, Delivery Proof & Dispute Pause",
    body: "Clients lock an optional Good-Faith Deposit in USDC (zero SOL price drift). Late-fee release stays paused until work is marked delivered, clients can pause slashing during revisions, and cancelled contracts refund 100%.",
  },
  {
    step: "02",
    label: "CoinGecko FX Oracle",
    title: "Multi-Currency FX Delay Cost Across 10 Fiats",
    body: "Freelancers invoice in USD and track real purchasing-power drift in NGN, INR, BRL, PHP, ARS, TRY, EUR, GBP, or MXN using live and historical CoinGecko FX data.",
  },
  {
    step: "03",
    label: "CoinGecko Liquidity Gate",
    title: "Pay in Any Safe Solana Token → Settle in USDC",
    body: "Before a client pays in SOL, JUP, BONK, EURC, or any custom SPL mint, CoinGecko On-Chain API verifies Raydium, Orca, and Meteora pool TVL and routes safe swaps into USDC via Jupiter v1.",
  },
  {
    step: "04",
    label: "On-Chain ProofPay",
    title: "Dynamic Solana Blinks & Fast-Payer Memos",
    body: "Every invoice generates a live Solana Blink that recalculates principal plus accrued late fees in real time, and anchors a verifiable Solana Memo receipt on Solscan.",
  },
];

export default function LandingPage() {
  const [items, setItems] = useState<EnrichedItem[]>([]);

  useEffect(() => {
    fetch("/api/invoices")
      .then((r) => r.json())
      .then((d) => {
        if (Array.isArray(d.invoices)) setItems(d.invoices);
      })
      .catch(() => {});
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-ledgerBg text-inkPrimary">
      <TopNav />

      <main className="mx-auto w-full max-w-[1160px] flex-1 px-4 py-12 sm:px-6 sm:py-16 lg:px-8 space-y-20">
        {/* Clean 2-Column Editorial Hero */}
        <section className="grid grid-cols-1 items-center gap-10 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-7 space-y-6">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-inkMuted">
              <span className="h-2 w-2 rounded-full bg-cobalt" />
              <span>Solana Mainnet · CoinGecko API · Jupiter v1</span>
            </div>

            <h1 className="font-serif text-[36px] font-bold tracking-[-0.025em] text-inkPrimary sm:text-[46px] lg:text-[50px] leading-[1.08]">
              Solana invoices with two-sided USDC escrow.
            </h1>

            <p className="max-w-[540px] text-[15px] sm:text-[16px] leading-relaxed text-inkSecondary">
              Protect freelancers from 60-day late payouts and protect clients from non-delivery —
              with USDC good-faith deposits, CoinGecko FX delay tracking, liquidity-checked token
              payments, and verifiable Solana Memo receipts.
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Link
                href="/create"
                className="inline-flex h-11 items-center gap-2 rounded-lg bg-cobalt px-5 text-[14px] font-semibold text-white hover:bg-cobaltHover transition-colors"
              >
                Create Protected Invoice
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                href="/dashboard"
                className="inline-flex h-11 items-center gap-2 rounded-lg border border-borderLedger bg-white px-5 text-[14px] font-semibold text-inkPrimary hover:bg-slate-50 transition-colors"
              >
                Open ProofPay Ledger
              </Link>
            </div>

            {/* Clean Specs Strip */}
            <div className="grid grid-cols-3 gap-4 border-t border-borderLedger pt-6 max-w-[480px]">
              <div>
                <div className="font-mono text-[18px] font-bold text-inkPrimary">USDC</div>
                <div className="text-[12px] text-inkMuted">Escrow Collateral</div>
              </div>
              <div>
                <div className="font-mono text-[18px] font-bold text-inkPrimary">10 Fiats</div>
                <div className="text-[12px] text-inkMuted">CoinGecko FX Tracking</div>
              </div>
              <div>
                <div className="font-mono text-[18px] font-bold text-inkPrimary">100%</div>
                <div className="text-[12px] text-inkMuted">Cancel-and-Refund</div>
              </div>
            </div>
          </div>

          {/* Right: Structured 4-Step Contract Lifecycle */}
          <div className="lg:col-span-5">
            <div className="overflow-hidden rounded-xl border border-borderLedger bg-white shadow-sm">
              <div className="flex items-center justify-between border-b border-borderSoft px-5 py-3.5">
                <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-inkPrimary">
                  Contract Lifecycle
                </span>
                <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-settled">
                  Two-Sided Escrow
                </span>
              </div>

              <div className="divide-y divide-borderSoft text-[13px]">
                <div className="p-4 flex items-start justify-between gap-3">
                  <div>
                    <div className="font-mono text-[10px] font-semibold uppercase text-inkMuted">
                      Step 1 · Agreement
                    </div>
                    <div className="mt-0.5 font-semibold text-inkPrimary">
                      Lock Optional USDC Good-Faith Deposit
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-cobalt">
                    0%–50%
                  </span>
                </div>

                <div className="p-4 flex items-start justify-between gap-3">
                  <div>
                    <div className="font-mono text-[10px] font-semibold uppercase text-inkMuted">
                      Step 2 · Deliverable Proof
                    </div>
                    <div className="mt-0.5 font-semibold text-inkPrimary">
                      Freelancer Marks Work Delivered
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-inkMuted">
                    Arms Tiers
                  </span>
                </div>

                <div className="p-4 flex items-start justify-between gap-3">
                  <div>
                    <div className="font-mono text-[10px] font-semibold uppercase text-inkMuted">
                      Step 3 · Client Protection
                    </div>
                    <div className="mt-0.5 font-semibold text-inkPrimary">
                      Pause Slashing on Dispute or Cancel &amp; Refund
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-caution">
                    Safeguard
                  </span>
                </div>

                <div className="bg-slate-50/80 p-4 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-mono text-[10px] font-semibold uppercase text-inkMuted">
                      Step 4 · Settlement
                    </div>
                    <div className="mt-0.5 font-semibold text-inkPrimary">
                      Any Safe Token → USDC + ProofPay Memo
                    </div>
                  </div>
                  <span className="shrink-0 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-settled">
                    Solscan
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Live Contracts Table (only shown when real user-created contracts exist) */}
        {items.length > 0 && (
          <section className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-inkMuted">
                  Active Ledger
                </p>
                <h2 className="mt-1 text-[22px] font-bold tracking-tight text-inkPrimary">
                  Recent Protected Contracts
                </h2>
              </div>
              <Link
                href="/dashboard"
                className="inline-flex items-center gap-1 font-mono text-[12px] font-semibold text-cobalt hover:underline"
              >
                View All ({items.length})
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            <div className="overflow-x-auto rounded-xl border border-borderLedger bg-white">
              <table className="w-full min-w-[620px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-borderSoft font-mono text-[11px] uppercase text-inkMuted">
                    <th className="px-5 py-3 font-medium">Contract</th>
                    <th className="px-4 py-3 font-medium">Client</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 text-right font-medium">Net Due</th>
                    <th className="px-5 py-3 text-right font-medium">Open</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-borderSoft">
                  {items.slice(0, 4).map(({ invoice, valuation }) => {
                    const isSettled = invoice.status === "settled";
                    const isCancelled = invoice.status === "cancelled";
                    const isLate = valuation.isOverdue && !isSettled && !isCancelled;
                    return (
                      <tr key={invoice.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="px-5 py-3.5">
                          <div className="font-semibold text-inkPrimary">{invoice.id}</div>
                          <div className="font-mono text-[11px] text-inkMuted">
                            {invoice.freelancerName}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-inkSecondary">{invoice.clientName}</td>
                        <td className="px-4 py-3.5 font-mono text-[11px] font-semibold">
                          {isSettled ? (
                            <span className="text-settled">SETTLED</span>
                          ) : isCancelled ? (
                            <span className="text-inkMuted">CANCELLED</span>
                          ) : invoice.status === "settlement_pending_escrow" ? (
                            <span className="text-caution">ESCROW PENDING</span>
                          ) : invoice.disputeActive ? (
                            <span className="text-caution">DISPUTE PAUSED</span>
                          ) : isLate ? (
                            <span className="text-overdue">
                              {valuation.daysLate}D LATE (+{valuation.appliedLateFeePct}%)
                            </span>
                          ) : (
                            <span className="text-cobalt">DUE IN {valuation.daysUntilDue}D</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5 text-right font-mono">
                          <div className="font-semibold text-inkPrimary">
                            ${valuation.netDueUsd.toLocaleString("en-US", { minimumFractionDigits: 2 })} USDC
                          </div>
                          <div className="text-[11px] text-inkMuted">
                            ≈ {formatFiat(valuation.netDueLocal, invoice.freelancerCurrency)}
                          </div>
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          <Link
                            href={`/invoice/${invoice.id}`}
                            className="inline-flex items-center gap-1 rounded-md border border-borderLedger bg-white px-3 py-1.5 font-mono text-[11px] font-semibold text-inkPrimary hover:border-cobalt hover:text-cobalt"
                          >
                            Inspect
                            <ArrowUpRight className="h-3 w-3" />
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Clean 2x2 Hairline Architecture Grid */}
        <section className="space-y-6">
          <div>
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-inkMuted">
              How It Works
            </p>
            <h2 className="mt-1 text-[22px] font-bold tracking-tight text-inkPrimary">
              Built for real freelance agreements on Solana
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-borderLedger bg-borderLedger md:grid-cols-2">
            {CAPABILITIES.map((item) => (
              <div key={item.step} className="bg-white p-6 sm:p-7 space-y-2.5">
                <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-inkMuted">
                  <span className="font-bold text-cobalt">{item.step}</span>
                  <span>·</span>
                  <span>{item.label}</span>
                </div>
                <h3 className="text-[16px] font-bold text-inkPrimary">{item.title}</h3>
                <p className="text-[13px] leading-relaxed text-inkSecondary">{item.body}</p>
              </div>
            ))}
          </div>
        </section>
      </main>

      <FooterAttribution />
    </div>
  );
}
