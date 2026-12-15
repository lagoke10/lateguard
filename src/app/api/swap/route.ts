import { NextRequest, NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { buildJupiterSwapTx } from "@/lib/jupiter";
import { loadInvoiceFromCloud } from "@/lib/store";
import { USDC_MINT } from "@/lib/catalog";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

function deriveUsdcAta(owner: string): string {
  const [ata] = PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), new PublicKey(USDC_MINT).toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata.toBase58();
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      quoteResponse?: unknown;
      userPublicKey?: string;
      invoiceId?: string;
    };
    if (!body.quoteResponse || !body.userPublicKey || !body.invoiceId) {
      return NextResponse.json(
        {
          error:
            "quoteResponse, userPublicKey, and invoiceId are required so swapped USDC routes strictly to the freelancer's USDC ATA.",
        },
        { status: 400 }
      );
    }

    const inv = await loadInvoiceFromCloud(body.invoiceId.trim());
    if (!inv || inv.status !== "pending") {
      return NextResponse.json(
        { error: "Active pending invoice not found for swap routing." },
        { status: 404 }
      );
    }

    const destinationTokenAccount = deriveUsdcAta(inv.freelancerWallet);
    const swapTransaction = await buildJupiterSwapTx({
      quoteResponse: body.quoteResponse,
      userPublicKey: body.userPublicKey,
      destinationTokenAccount,
    });
    return NextResponse.json({ swapTransaction, destinationTokenAccount });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to build Jupiter swap transaction" },
      { status: 500 }
    );
  }
}
