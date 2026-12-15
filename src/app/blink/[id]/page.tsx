"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Zap, ExternalLink, ShieldCheck } from "lucide-react";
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
  const id = params?.id ?? "INV-2026-014";
  const [action, setAction] = useState<ActionResponse | null>(null);

  useEffect(() => {
    fetch(`/api/actions/pay/${encodeURIComponent(id)}`)
      .then((r) => r.json())
      .then((d) => setAction(d))
      .catch(() => {});
  }, [id]);

  return (
    <div className="flex min-h-screen flex-col">
      <TopNav />
      <main className="mx-auto flex w-full max-w-[640px] flex-1 flex-col justify-center px-4 py-12">
        <Link
          href={`/invoice/${id}`}
          className="mb-4 font-mono text-[12px] font-semibold text-cobalt hover:underline"
        >
          ← Open Full Protected Invoice ({id})
        </Link>

        <div className="overflow-hidden rounded-2xl border border-borderLedger bg-white shadow-md">
          <div className="flex items-center justify-between bg-inkPrimary px-5 py-3 font-mono text-[11px] font-semibold text-white">
            <span className="inline-flex items-center gap-1.5">
              <Zap className="h-3.5 w-3.5 text-amber-400" />
              SOLANA ACTION / BLINK · V2.1.3
            </span>
            <a
              href={`/api/actions/pay/${id}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-blue-300 hover:underline"
            >
              Action JSON <ExternalLink className="h-3 w-3" />
            </a>
          </div>

          <div className="p-6 space-y-5">
            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-cobalt text-white">
                <ShieldCheck className="h-6 w-6" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-inkPrimary">
                  {action?.title ?? `LateGuard Invoice ${id}`}
                </h1>
                <p className="mt-1 text-[13px] leading-relaxed text-inkSecondary">
                  {action?.description ?? "Loading live CoinGecko valuation and late-fee schedule..."}
                </p>
              </div>
            </div>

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
              · Settles via Jupiter on Solana
            </div>
          </div>
        </div>
      </main>
      <FooterAttribution />
    </div>
  );
}
