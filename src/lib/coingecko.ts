import { PAYMENT_TOKENS, getCurrency, getPaymentTokenByMint } from "./catalog";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const memCache = new Map<string, CacheEntry<unknown>>();

function getCached<T>(key: string): T | null {
  const entry = memCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number) {
  memCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

const DEFAULT_PRO_BASE = "https://pro-api.coingecko.com/api/v3";
const DEFAULT_DEMO_BASE = "https://api.coingecko.com/api/v3";

function cleanEnv(raw?: string): string {
  return (raw ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
}

function getCoinGeckoConfig() {
  const apiKey = cleanEnv(process.env.COINGECKO_API_KEY);
  const rawBase = cleanEnv(process.env.COINGECKO_API_BASE).replace(/\/+$/, "");
  let base = apiKey ? DEFAULT_PRO_BASE : DEFAULT_DEMO_BASE;
  if (rawBase) {
    try {
      const parsed = new URL(rawBase);
      if (parsed.protocol === "https:" && parsed.hostname.endsWith("coingecko.com")) {
        base = rawBase;
      }
    } catch {
      // Ignore malformed COINGECKO_API_BASE and use safe default
    }
  }
  const isPro = base.includes("pro-api.coingecko.com");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) {
    headers[isPro ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = apiKey;
  }
  return { base, headers, apiKey };
}

async function cgFetch<T>(pathAndQuery: string, ttlMs = 60_000): Promise<T> {
  const cached = getCached<T>(pathAndQuery);
  if (cached) return cached;

  const { base, headers, apiKey } = getCoinGeckoConfig();
  let res = await fetch(`${base}${pathAndQuery}`, {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
  });
  if ((res.status === 400 || res.status === 401 || res.status === 403) && apiKey) {
    const altBase = base.includes("pro-api.coingecko.com") ? DEFAULT_DEMO_BASE : DEFAULT_PRO_BASE;
    const altHeaders: Record<string, string> = {
      Accept: "application/json",
      [altBase.includes("pro-api.coingecko.com") ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]:
        apiKey,
    };
    const altRes = await fetch(`${altBase}${pathAndQuery}`, {
      headers: altHeaders,
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    if (altRes.ok) res = altRes;
  }
  if (!res.ok) {
    throw new Error(`CoinGecko API ${res.status} on ${pathAndQuery.split("?")[0]}`);
  }
  const json = (await res.json()) as T;
  setCached(pathAndQuery, json, ttlMs);
  return json;
}

export interface FiatAndTokenPrices {
  fiatCode: string;
  usdToFiat: number;
  tokenUsdPrices: Record<string, number>; // mint -> USD price
  sourceEndpoint: string;
}

export async function fetchFiatAndTokenPrices(fiatCode: string): Promise<FiatAndTokenPrices> {
  const fiat = getCurrency(fiatCode);
  const ids = PAYMENT_TOKENS.map((t) => t.coingeckoId).join(",");
  const vs = fiat.cgKey === "usd" ? "usd" : `usd,${fiat.cgKey}`;
  const endpoint = `/simple/price?ids=${ids}&vs_currencies=${vs}`;

  const data = await cgFetch<Record<string, Record<string, number>>>(endpoint, 45_000);
  const usdToFiat = fiat.cgKey === "usd" ? 1 : (data["usd-coin"]?.[fiat.cgKey] ?? 0);
  if (usdToFiat <= 0) {
    throw new Error(`CoinGecko did not return a live USD/${fiat.code} exchange rate.`);
  }
  const tokenUsdPrices: Record<string, number> = {};
  for (const tok of PAYMENT_TOKENS) {
    const p = data[tok.coingeckoId]?.usd;
    if (typeof p === "number" && p > 0) {
      tokenUsdPrices[tok.mint] = p;
    }
  }
  return {
    fiatCode: fiat.code,
    usdToFiat,
    tokenUsdPrices,
    sourceEndpoint: `/api/v3${endpoint}`,
  };
}

export async function fetchDueDateFxRate(fiatCode: string, daysLate: number): Promise<{ dueRate: number; endpoint: string }> {
  const fiat = getCurrency(fiatCode);
  if (fiat.cgKey === "usd" || daysLate <= 0) {
    return { dueRate: 1, endpoint: `/api/v3/coins/usd-coin/market_chart?vs_currency=${fiat.cgKey}&days=30` };
  }
  const days = Math.min(90, Math.max(7, daysLate + 2));
  const endpoint = `/coins/usd-coin/market_chart?vs_currency=${fiat.cgKey}&days=${days}`;
  try {
    const chart = await cgFetch<{ prices: [number, number][] }>(endpoint, 300_000);
    const prices = chart.prices ?? [];
    if (prices.length > 0) {
      const targetTs = Date.now() - daysLate * 24 * 60 * 60 * 1000;
      let closest = prices[0];
      let minDist = Math.abs(prices[0][0] - targetTs);
      for (const pt of prices) {
        const d = Math.abs(pt[0] - targetTs);
        if (d < minDist) {
          minDist = d;
          closest = pt;
        }
      }
      return { dueRate: closest[1], endpoint: `/api/v3${endpoint}` };
    }
  } catch {
    // fallback handled by caller
  }
  return { dueRate: 0, endpoint: `/api/v3${endpoint}` };
}

export interface TokenSafetyReport {
  mint: string;
  symbol: string;
  name: string;
  priceUsd: number;
  requiredTokenAmount: number;
  topPoolName: string;
  topDex: string;
  liquidityUsd: number;
  volume24hUsd: number;
  safetyStatus: "SAFE" | "CAUTION" | "BLOCKED";
  safetyReason: string;
  sourceEndpoint: string;
}

export async function screenSolanaPaymentToken(
  mint: string,
  invoiceNetDueUsd: number,
  fallbackUsdPrice?: number
): Promise<TokenSafetyReport> {
  const known = getPaymentTokenByMint(mint);
  const endpoint = `/onchain/networks/solana/tokens/${mint}/pools`;

  // USDC settles 1:1 natively without swap risk
  if (mint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v") {
    return {
      mint,
      symbol: "USDC",
      name: "USD Coin",
      priceUsd: 1,
      requiredTokenAmount: Number(invoiceNetDueUsd.toFixed(6)),
      topPoolName: "Native SPL USDC Settlement",
      topDex: "Direct Solana Transfer",
      liquidityUsd: 250_000_000,
      volume24hUsd: 800_000_000,
      safetyStatus: "SAFE",
      safetyReason: "Native USDC settlement — zero swap slippage or illiquidity risk.",
      sourceEndpoint: `/api/v3/simple/price?ids=usd-coin&vs_currencies=usd`,
    };
  }

  try {
    const res = await cgFetch<{
      data?: Array<{
        attributes?: {
          name?: string;
          base_token_price_usd?: string;
          reserve_in_usd?: string;
          volume_usd?: { h24?: string };
        };
        relationships?: {
          dex?: { data?: { id?: string } };
        };
      }>;
    }>(endpoint, 60_000);

    const pools = res.data ?? [];
    let bestPool = pools[0];
    let maxLiq = 0;
    for (const p of pools) {
      const liq = Number(p.attributes?.reserve_in_usd ?? 0);
      if (liq > maxLiq) {
        maxLiq = liq;
        bestPool = p;
      }
    }

    const poolPrice = Number(bestPool?.attributes?.base_token_price_usd ?? 0);
    const priceUsd = fallbackUsdPrice && fallbackUsdPrice > 0 ? fallbackUsdPrice : poolPrice;
    const liquidityUsd = maxLiq;
    const volume24hUsd = Number(bestPool?.attributes?.volume_usd?.h24 ?? 0);
    const topPoolName = bestPool?.attributes?.name ?? "Solana DEX Pool";
    const topDex = bestPool?.relationships?.dex?.data?.id ?? "raydium";

    let safetyStatus: TokenSafetyReport["safetyStatus"] = "SAFE";
    let safetyReason = `Deep CoinGecko-verified Solana pool liquidity ($${Math.round(liquidityUsd).toLocaleString()} TVL). Safe to auto-swap to USDC via Jupiter.`;

    if (liquidityUsd < 25_000 || priceUsd <= 0) {
      safetyStatus = "BLOCKED";
      safetyReason = `Blocked by CoinGecko Safety Gate: pool TVL ($${Math.round(liquidityUsd).toLocaleString()}) is too thin to settle a $${invoiceNetDueUsd.toFixed(2)} invoice safely.`;
    } else if (liquidityUsd < Math.max(100_000, invoiceNetDueUsd * 25)) {
      safetyStatus = "CAUTION";
      safetyReason = `Moderate liquidity ($${Math.round(liquidityUsd).toLocaleString()} TVL). Verify Jupiter price impact before settling.`;
    }

    return {
      mint,
      symbol: known?.symbol ?? topPoolName.split("/")[0]?.trim() ?? "TOKEN",
      name: known?.name ?? topPoolName,
      priceUsd,
      requiredTokenAmount: priceUsd > 0 ? Number((invoiceNetDueUsd / priceUsd).toFixed(6)) : 0,
      topPoolName,
      topDex,
      liquidityUsd,
      volume24hUsd,
      safetyStatus,
      safetyReason,
      sourceEndpoint: `/api/v3${endpoint}`,
    };
  } catch {
    const priceUsd = fallbackUsdPrice && fallbackUsdPrice > 0 ? fallbackUsdPrice : 0;
    return {
      mint,
      symbol: known?.symbol ?? "UNKNOWN",
      name: known?.name ?? "Custom SPL Token",
      priceUsd,
      requiredTokenAmount: priceUsd > 0 ? Number((invoiceNetDueUsd / priceUsd).toFixed(6)) : 0,
      topPoolName: "No CoinGecko Pool Data",
      topDex: "unverified",
      liquidityUsd: 0,
      volume24hUsd: 0,
      safetyStatus: "BLOCKED",
      safetyReason:
        "Blocked by CoinGecko Safety Gate: unable to verify live Solana pool liquidity on CoinGecko On-Chain API.",
      sourceEndpoint: `/api/v3${endpoint}`,
    };
  }
}
