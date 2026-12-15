import React from "react";

export function FooterAttribution() {
  return (
    <footer className="mt-16 border-t border-borderSoft bg-white">
      <div className="mx-auto flex max-w-[1240px] flex-col items-center justify-between gap-2 px-4 py-5 text-[12px] text-inkMuted sm:flex-row sm:px-6 lg:px-8">
        <div>
          LateGuard — Non-custodial Solana invoicing, automatic late-fee escalation &amp; on-chain
          ProofPay receipts.
        </div>
        <div>
          Live FX, token pricing &amp; Solana pool liquidity provided by{" "}
          <a
            href="https://www.coingecko.com/en/api?utm_source=lateguard&utm_medium=referral"
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-cobalt hover:underline"
          >
            CoinGecko API
          </a>
          {" · "}Solana Mainnet · Jupiter Swap v1
        </div>
      </div>
    </footer>
  );
}
