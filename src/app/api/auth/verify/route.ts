import { NextRequest, NextResponse } from "next/server";
import {
  createSessionCookieValue,
  SESSION_COOKIE_NAME,
  verifyWalletChallengeSignature,
} from "@/lib/wallet-auth";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      wallet?: string;
      signatureBase64?: string;
      challengeToken?: string;
    };

    if (!body.wallet || !body.signatureBase64 || !body.challengeToken) {
      return NextResponse.json(
        { error: "wallet, signatureBase64, and challengeToken are required." },
        { status: 400 }
      );
    }

    const result = verifyWalletChallengeSignature({
      wallet: body.wallet,
      signatureBase64: body.signatureBase64,
      challengeToken: body.challengeToken,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 401 });
    }

    const res = NextResponse.json({ ok: true, wallet: result.wallet });
    res.cookies.set(SESSION_COOKIE_NAME, createSessionCookieValue(result.wallet), {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 12 * 60 * 60,
    });
    return res;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Wallet verification failed." },
      { status: 400 }
    );
  }
}
