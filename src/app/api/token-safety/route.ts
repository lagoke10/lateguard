import { NextRequest, NextResponse } from "next/server";
import { getPaymentTokenByMint } from "@/lib/catalog";
import { fetchFiatAndTokenPrices, screenSolanaPaymentToken } from "@/lib/coingecko";
import { getJupiterExactInQuote } from "@/lib/jupiter";

export async function GET(req: NextRequest) {
  const mint = req.nextUrl.searchParams.get("mint")?.trim();
  const amountUsd = Number(req.nextUrl.searchParams.get("amountUsd") ?? 100);

  if (!mint || mint.length < 32) {
    return NextResponse.json({ error: "Valid Solana SPL mint address is required." }, { status: 400 });
  }

  const prices = await fetchFiatAndTokenPrices("USD");
  const fallbackUsd = prices.tokenUsdPrices[mint];
  const report = await screenSolanaPaymentToken(mint, amountUsd, fallbackUsd);

  const known = getPaymentTokenByMint(mint);
  let jupiterQuote = null;
  if (report.safetyStatus !== "BLOCKED" && report.requiredTokenAmount > 0) {
    const decimals = known?.decimals ?? 6;
    const rawAmt = Math.max(1, Math.round(report.requiredTokenAmount * Math.pow(10, decimals))).toString();
    jupiterQuote = await getJupiterExactInQuote({
      inputMint: mint,
      amountRaw: rawAmt,
    });
  }

  return NextResponse.json({
    report,
    jupiterQuote,
  });
}
