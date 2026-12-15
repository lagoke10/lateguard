import { USDC_MINT } from "./catalog";

export interface JupiterQuoteSummary {
  inputMint: string;
  outputMint: string;
  inAmountRaw: string;
  outAmountUsdc: number;
  priceImpactPct: number;
  routeLabel: string;
  rawQuote: unknown;
}

export async function getJupiterExactInQuote(params: {
  inputMint: string;
  amountRaw: string;
  slippageBps?: number;
}): Promise<JupiterQuoteSummary | null> {
  if (params.inputMint === USDC_MINT) return null;
  const slippage = params.slippageBps ?? 100;
  const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(
    params.inputMint
  )}&outputMint=${USDC_MINT}&amount=${encodeURIComponent(params.amountRaw)}&slippageBps=${slippage}`;

  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const raw = (await res.json()) as {
      inAmount?: string;
      outAmount?: string;
      priceImpactPct?: string;
      routePlan?: Array<{ swapInfo?: { label?: string } }>;
    };
    const outAmountUsdc = Number(raw.outAmount ?? 0) / 1_000_000;
    const routeLabel =
      raw.routePlan?.map((r) => r.swapInfo?.label).filter(Boolean).join(" → ") || "Jupiter Aggregator";
    return {
      inputMint: params.inputMint,
      outputMint: USDC_MINT,
      inAmountRaw: raw.inAmount ?? params.amountRaw,
      outAmountUsdc: Number(outAmountUsdc.toFixed(4)),
      priceImpactPct: Number((Number(raw.priceImpactPct ?? 0) * 100).toFixed(3)),
      routeLabel,
      rawQuote: raw,
    };
  } catch {
    return null;
  }
}

export async function buildJupiterSwapTx(params: {
  quoteResponse: unknown;
  userPublicKey: string;
  destinationTokenAccount?: string;
}): Promise<string> {
  const res = await fetch("https://lite-api.jup.ag/swap/v1/swap", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: params.quoteResponse,
      userPublicKey: params.userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: "auto",
      ...(params.destinationTokenAccount
        ? { destinationTokenAccount: params.destinationTokenAccount }
        : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`Jupiter swap build failed (${res.status})`);
  }
  const json = (await res.json()) as { swapTransaction?: string };
  if (!json.swapTransaction) {
    throw new Error("Jupiter did not return a swapTransaction.");
  }
  return json.swapTransaction;
}
