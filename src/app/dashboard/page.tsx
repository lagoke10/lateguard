"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, Clock, ExternalLink, Plus, RefreshCw, ShieldCheck } from "lucide-react";
import { TopNav } from "@/components/layout/TopNav";
import { FooterAttribution } from "@/components/layout/FooterAttribution";
import { formatFiat } from "@/lib/catalog";
import type { PublicLedgerSummary } from "@/lib/store";
import type { InvoiceValuation } from "@/lib/late-fee";

interface EnrichedItem {
  invoice: PublicLedgerSummary;
  valuation: InvoiceValuation;
}

export default function DashboardPage() {
  const [items, setItems] = useState<EnrichedItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "overdue" | "settled">("all");

  const loadLedger = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const r = await fetch("/api/invoices");
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(d.message || d.error || `Ledger provider unavailable (HTTP ${r.status}).`);
      }
      if (Array.isArray(d.invoices)) {
        setItems(d.invoices);
      } else {
        throw new Error("Malformed ledger response from server.");
      }
    } catch (err) {
      setItems([]);
      setLoadError(
        err instanceof Error ? err.message : "Unable to reach CoinGecko FX or invoice storage."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadLedger();
  }, [loadLedger]);

  const filtered = items.filter((item) => {
    if (filter === "overdue") return item.invoice.status === "pending" && item.valuation.isOverdue;
    if (filter === "settled") return item.invoice.status === "settled";
    return true;
  });

  const totalVolume = items.reduce((s, i) => s + i.invoice.principalUsd, 0);
  const totalLateFees = items.reduce((s, i) => s + i.valuation.lateFeeUsd, 0);
  const settledCount = items.filter((i) => i.invoice.status === "settled").length;
  const overdueCount = items.filter((i) => i.invoice.status === "pending" && i.valuation.isOverdue).length;

  return (
    <div className="flex min-h-screen flex-col">
      <TopNav />
      <main className="mx-auto w-full max-w-[1240px] flex-1 px-4 py-10 sm:px-6 lg:px-8 space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-cobalt">
              FREELANCER LEDGER &amp; PROOFPAY REPUTATION
            </div>
            <h1 className="mt-1 font-serif text-3xl font-bold text-inkPrimary">
              Protected Invoices &amp; On-Chain Payment Proof
            </h1>
          </div>
          <Link
            href="/create"
            className="inline-flex items-center gap-2 rounded-lg bg-cobalt px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-cobaltHover"
          >
            <Plus className="h-4 w-4" />
            New Protected Invoice
          </Link>
        </div>

        {loadError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-300 bg-red-50 px-5 py-4 text-[13px] text-overdue"
          >
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="h-5 w-5 shrink-0" />
              <div>
                <div className="font-mono text-[11px] font-bold uppercase">
                  LIVE DATA PROVIDER / STORAGE OUTAGE
                </div>
                <div>{loadError}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={loadLedger}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-white px-3.5 py-2 font-mono text-[11px] font-semibold text-overdue hover:bg-red-100"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </button>
          </div>
        )}

        {/* KPI Strip */}
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-borderSoft bg-white p-5">
            <div className="font-mono text-[11px] uppercase text-inkMuted">Total Contract Value</div>
            <div className="mt-1.5 font-mono text-2xl font-bold text-inkPrimary">
              {loadError ? "—" : `$${totalVolume.toLocaleString()}`}
            </div>
          </div>
          <div className="rounded-xl border border-borderSoft bg-white p-5">
            <div className="font-mono text-[11px] uppercase text-inkMuted">Accrued Late Fees</div>
            <div className="mt-1.5 font-mono text-2xl font-bold text-overdue">
              {loadError ? "—" : `+$${totalLateFees.toFixed(2)}`}
            </div>
          </div>
          <div className="rounded-xl border border-borderSoft bg-white p-5">
            <div className="font-mono text-[11px] uppercase text-inkMuted">Active Overdue</div>
            <div className="mt-1.5 font-mono text-2xl font-bold text-caution">
              {loadError ? "—" : overdueCount}
            </div>
          </div>
          <div className="rounded-xl border border-borderSoft bg-white p-5">
            <div className="font-mono text-[11px] uppercase text-inkMuted">On-Chain ProofPay Receipts</div>
            <div className="mt-1.5 font-mono text-2xl font-bold text-settled">
              {loadError ? "—" : settledCount}
            </div>
          </div>
        </section>

        {/* Filter Tabs */}
        <div className="flex gap-2">
          {(["all", "overdue", "settled"] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setFilter(tab)}
              className={`rounded-lg px-4 py-2 font-mono text-[12px] font-semibold uppercase ${
                filter === tab
                  ? "bg-inkPrimary text-white"
                  : "border border-borderSoft bg-white text-inkSecondary hover:bg-slate-50"
              }`}
            >
              {tab}
            </button>
          ))}
        </div>

        {/* Invoice Table */}
        <section className="overflow-hidden rounded-xl border border-borderLedger bg-white shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead className="border-b border-borderSoft bg-slate-50 font-mono text-[11px] uppercase text-inkMuted">
                <tr>
                  <th className="px-5 py-3.5">Invoice &amp; Counterparty</th>
                  <th className="px-5 py-3.5">Status / Reliability</th>
                  <th className="px-5 py-3.5">Principal + Late Fee</th>
                  <th className="px-5 py-3.5">Local Value (CoinGecko)</th>
                  <th className="px-5 py-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-borderSoft">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="px-5 py-8 text-center font-mono text-[12px] text-inkMuted">
                      Loading live CoinGecko FX &amp; Solana invoice ledger...
                    </td>
                  </tr>
                ) : filtered.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-5 py-8 text-center text-[13px] text-inkMuted">
                      {loadError ? "Ledger data unavailable during outage." : "No matching invoices yet."}
                    </td>
                  </tr>
                ) : (
                  filtered.map(({ invoice, valuation }) => {
                    const isSettled = invoice.status === "settled";
                    const isPendingEscrow = invoice.status === "settlement_pending_escrow";
                    return (
                      <tr key={invoice.id} className="hover:bg-slate-50/70">
                        <td className="px-5 py-4">
                          <div className="font-mono text-[11px] font-bold text-inkMuted">{invoice.id}</div>
                          <div className="font-semibold text-inkPrimary">{invoice.clientName}</div>
                          <div className="text-[12px] text-inkSecondary">
                            Freelancer: {invoice.freelancerName}
                          </div>
                        </td>
                        <td className="px-5 py-4">
                          {isSettled ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-mono text-[11px] font-bold text-settled">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              {valuation.reliabilityBadge === "FAST_PAYER" ? "FAST PAYER" : "SETTLED"}
                            </span>
                          ) : isPendingEscrow ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 font-mono text-[11px] font-bold text-caution">
                              ESCROW PENDING
                            </span>
                          ) : invoice.status === "cancelled" ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-1 font-mono text-[11px] font-bold text-slate-600">
                              CANCELLED
                            </span>
                          ) : invoice.disputeActive ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 font-mono text-[11px] font-bold text-caution">
                              DISPUTE PAUSED (72H)
                            </span>
                          ) : valuation.isOverdue ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-1 font-mono text-[11px] font-bold text-overdue">
                              <Clock className="h-3.5 w-3.5" />
                              {valuation.daysLate}d LATE (+{valuation.appliedLateFeePct}%)
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 font-mono text-[11px] font-bold text-cobalt">
                              <ShieldCheck className="h-3.5 w-3.5" />
                              DUE IN {valuation.daysUntilDue}d
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-4 font-mono">
                          <div className="font-bold text-inkPrimary">${valuation.netDueUsd.toFixed(2)} USDC</div>
                          {valuation.lateFeeUsd > 0 && (
                            <div className="text-[11px] text-overdue">
                              incl. +${valuation.lateFeeUsd.toFixed(2)} late fee
                            </div>
                          )}
                        </td>
                        <td className="px-5 py-4 font-mono text-inkSecondary">
                          {formatFiat(valuation.netDueLocal, invoice.freelancerCurrency)} (
                          {invoice.freelancerCurrency})
                        </td>
                        <td className="px-5 py-4 text-right">
                          <div className="inline-flex items-center gap-2">
                            <Link
                              href={`/invoice/${invoice.id}`}
                              className="rounded-md bg-cobalt px-3 py-1.5 font-mono text-[11px] font-semibold text-white hover:bg-cobaltHover"
                            >
                              Open
                            </Link>
                            {invoice.settledTxSig && (
                              <a
                                href={`https://solscan.io/tx/${invoice.settledTxSig}`}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 rounded-md border border-borderSoft px-2.5 py-1.5 font-mono text-[11px] text-settled hover:bg-emerald-50"
                              >
                                Memo
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </main>
      <FooterAttribution />
    </div>
  );
}
