import { NextRequest, NextResponse } from "next/server";
import { buildJupiterSwapTx } from "@/lib/jupiter";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      quoteResponse?: unknown;
      userPublicKey?: string;
    };
    if (!body.quoteResponse || !body.userPublicKey) {
      return NextResponse.json(
        { error: "quoteResponse and userPublicKey are required." },
        { status: 400 }
      );
    }
    const swapTransaction = await buildJupiterSwapTx({
      quoteResponse: body.quoteResponse,
      userPublicKey: body.userPublicKey,
    });
    return NextResponse.json({ swapTransaction });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to build Jupiter swap transaction" },
      { status: 500 }
    );
  }
}
