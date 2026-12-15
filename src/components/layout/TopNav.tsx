"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import dynamic from "next/dynamic";

const WalletMultiButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false }
);

export function TopNav() {
  const pathname = usePathname();
  const links = [
    { href: "/", label: "Overview" },
    { href: "/create", label: "Create Invoice" },
    { href: "/dashboard", label: "Ledger & ProofPay" },
  ];

  return (
    <header className="sticky top-0 z-40 border-b border-borderSoft bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-[1240px] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
        <Link href="/" className="flex items-center gap-2.5">
          <img
            src="/lateguard-logo.jpg"
            alt="LateGuard"
            className="h-9 w-9 rounded-lg object-cover shadow-sm shrink-0"
          />
          <div>
            <div className="text-[15px] font-bold tracking-tight text-inkPrimary leading-none">
              LATEGUARD
            </div>
            <div className="mt-0.5 font-mono text-[10px] uppercase tracking-wider text-inkMuted">
              Solana Invoice Protection
            </div>
          </div>
        </Link>

        <nav className="hidden items-center gap-1 md:flex">
          {links.map((l) => {
            const active = pathname === l.href;
            return (
              <Link
                key={l.href}
                href={l.href}
                className={`rounded-lg px-3.5 py-2 text-[13px] font-semibold transition ${
                  active
                    ? "bg-slate-100 text-cobalt"
                    : "text-inkSecondary hover:bg-slate-50 hover:text-inkPrimary"
                }`}
              >
                {l.label}
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-3">
          <Link
            href="/create"
            className="hidden rounded-lg bg-cobalt px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-cobaltHover sm:inline-flex"
          >
            + New Invoice
          </Link>
          <WalletMultiButton />
        </div>
      </div>
    </header>
  );
}
