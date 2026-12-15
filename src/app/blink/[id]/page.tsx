"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { AlertTriangle, Zap, ExternalLink, ShieldCheck } from "lucide-react";
import { TopNav } from "@/components/layout/TopNav";
import { FooterAttribution } from "@/components/layout/FooterAttribution";

interface ActionResponse {
  title: string;
  description: string;
  label: string;
  disabled?: boolean;
  links?: { actions?: Array<{ label: string; href: string }> };
}

export default function BlinkCardPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const [action, setAction] = useState<ActionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!id) {
      setLoading(false);
      setError("Missing invoice ID.");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/actions/pay/${encodeURIComponent(id)}`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          throw new Error(
            d.error ||
              (r.status === 404
                ? `Invoice "${id}" was not found.`
                : `Failed to load Blink (${r.status}).`)
          );
        }
        return d as ActionResponse;
      })
      .then((d) => {
        if (!cancelled) setAction(d);
      })
      .catch((err) => {
        if (!cancelled) {
          setAction(null);
          setError(err instanceof Error ? err.message : "Failed to load Solana Blink.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <div className="flex min-h-screen flex-col">
      <TopNav />
      <main className="mx-auto flex w-full max-w-[640px] flex-1 flex-col justify-center px-4 py-12">
        <Link
          href={error ? "/dashboard" : `/invoice/${id}`}
          className="mb-4 font-mono text-[12px] font-semibold text-cobalt hover:underline"
        >
          {error ? "← Back to ProofPay Ledger" : `← Open Full Protected Invoice (${id})`}
        </Link>

        <div className="overflow-hidden rounded-2xl border border-borderLedger bg-white shadow-md">
          <div className="flex items-center justify-between bg-inkPrimary px-5 py-3 font-mono text-[11px] font-semibold text-white">
            <span className="inline-flex items-center gap-1.5">
              <Zap className="h-3.5 w-3.5 text-amber-400" />
              SOLANA ACTION / BLINK · V2.1.3
            </span>
            {!error && (
              <a
                href={`/api/actions/pay/${id}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-blue-300 hover:underline"
              >
                Action JSON <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>

          <div className="p-6 space-y-5">
            {error ? (
              <div className="space-y-4 text-center py-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-overdue">
                  <AlertTriangle className="h-6 w-6" />
                </div>
                <div>
                  <div className="font-mono text-[11px] font-bold uppercase text-overdue">
                    BLINK UNAVAILABLE
                  </div>
                  <h1 className="mt-1 text-xl font-bold text-inkPrimary">{error}</h1>
                  <p className="mt-1 text-[13px] text-inkSecondary">
                    Check the invoice ID or create a new protected Solana invoice.
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2.5 pt-2">
                  <Link
                    href="/create"
                    className="rounded-lg bg-cobalt px-4 py-2 text-[13px] font-semibold text-white hover:bg-cobaltHover"
                  >
                    + Create Invoice
                  </Link>
                  <Link
                    href="/dashboard"
                    className="rounded-lg border border-borderLedger bg-white px-4 py-2 text-[13px] font-semibold text-inkPrimary hover:bg-slate-50"
                  >
                    Open Ledger
                  </Link>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start gap-3">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-cobalt text-white">
                    <ShieldCheck className="h-6 w-6" />
                  </div>
                  <div>
                    <h1 className="text-xl font-bold text-inkPrimary">
                      {loading ? `Loading LateGuard Invoice ${id}...` : action?.title ?? `LateGuard Invoice ${id}`}
                    </h1>
                    <p className="mt-1 text-[13px] leading-relaxed text-inkSecondary">
                      {loading
                        ? "Fetching live CoinGecko valuation and late-fee schedule..."
                        : action?.description}
                    </p>
                  </div>
                </div>

                {!loading && (
                  <div className="space-y-2.5">
                    {(action?.links?.actions ?? []).map((act) => (
                      <Link
                        key={act.label}
                        href={`/invoice/${id}`}
                        className="block w-full rounded-lg bg-cobalt px-4 py-3 text-center text-[14px] font-semibold text-white hover:bg-cobaltHover"
                      >
                        {act.label}
                      </Link>
                    ))}
                  </div>
                )}

                <div className="border-t border-borderSoft pt-3 text-center font-mono text-[11px] text-inkMuted">
                  Dynamic late-fee valuation powered by{" "}
                  <a
                    href="https://www.coingecko.com/en/api?utm_source=lateguard&utm_medium=referral"
                    target="_blank"
                    rel="noreferrer"
                    className="font-semibold text-cobalt hover:underline"
                  >
                    CoinGecko API
                  </a>{" "}
                  · Direct USDC settlement on Solana
                </div>
              </>
            )}
          </div>
        </div>
      </main>
      <FooterAttribution />
    </div>
  );
}
