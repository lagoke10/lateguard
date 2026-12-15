import type { Metadata } from "next";
import "./globals.css";
import { SolanaWalletProvider } from "@/components/providers/SolanaWalletProvider";

export const metadata: Metadata = {
  title: "LateGuard — Anti-Late-Payment Solana Invoices & ProofPay Ledger",
  description:
    "Auto-escalating late fees, CoinGecko multi-currency FX delay tracking, any-token Solana payment safety gate via Jupiter, and verifiable on-chain Fast-Payer receipts.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-ledgerBg text-inkPrimary">
        <SolanaWalletProvider>{children}</SolanaWalletProvider>
      </body>
    </html>
  );
}
