import { NextRequest, NextResponse } from "next/server";

const RPC_CANDIDATES = [
  process.env.SOLANA_RPC_URL?.trim(),
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
].filter((u): u is string => Boolean(u));

export async function POST(req: NextRequest) {
  const body = await req.text();
  for (const rpcUrl of RPC_CANDIDATES) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        cache: "no-store",
      });
      if (res.ok) {
        const text = await res.text();
        return new NextResponse(text, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    } catch {
      // failover to next RPC
    }
  }
  return NextResponse.json({ error: "All Solana RPC endpoints failed." }, { status: 502 });
}
