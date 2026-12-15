import { NextRequest, NextResponse } from "next/server";
import { createWalletChallenge, getVerifiedSessionWallet } from "@/lib/wallet-auth";

export async function GET(req: NextRequest) {
  const wallet = req.nextUrl.searchParams.get("wallet")?.trim();
  const sessionWallet = getVerifiedSessionWallet(req);

  if (!wallet) {
    return NextResponse.json({ authenticatedWallet: sessionWallet });
  }

  try {
    const host = req.headers.get("host") || "localhost";
    const challenge = createWalletChallenge(wallet, host);
    return NextResponse.json({
      authenticatedWallet: sessionWallet,
      ...challenge,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid Solana wallet address." },
      { status: 400 }
    );
  }
}
