export interface FiatCurrency {
  code: string;
  cgKey: string;
  symbol: string;
  name: string;
}

export interface PaymentToken {
  symbol: string;
  name: string;
  mint: string;
  decimals: number;
  coingeckoId: string;
  logoUrl: string;
  isStablecoin?: boolean;
}

export const FIAT_CURRENCIES: FiatCurrency[] = [
  { code: "NGN", cgKey: "ngn", symbol: "₦", name: "Nigerian Naira" },
  { code: "USD", cgKey: "usd", symbol: "$", name: "U.S. Dollar" },
  { code: "BRL", cgKey: "brl", symbol: "R$", name: "Brazilian Real" },
  { code: "INR", cgKey: "inr", symbol: "₹", name: "Indian Rupee" },
  { code: "PHP", cgKey: "php", symbol: "₱", name: "Philippine Peso" },
  { code: "ARS", cgKey: "ars", symbol: "ARS$", name: "Argentine Peso" },
  { code: "TRY", cgKey: "try", symbol: "₺", name: "Turkish Lira" },
  { code: "EUR", cgKey: "eur", symbol: "€", name: "Euro" },
  { code: "GBP", cgKey: "gbp", symbol: "£", name: "British Pound" },
  { code: "MXN", cgKey: "mxn", symbol: "MX$", name: "Mexican Peso" },
];

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

export const PAYMENT_TOKENS: PaymentToken[] = [
  {
    symbol: "USDC",
    name: "USD Coin",
    mint: USDC_MINT,
    decimals: 6,
    coingeckoId: "usd-coin",
    logoUrl: "https://coin-images.coingecko.com/coins/images/6319/small/usdc.png",
    isStablecoin: true,
  },
  {
    symbol: "SOL",
    name: "Solana",
    mint: "So11111111111111111111111111111111111111112",
    decimals: 9,
    coingeckoId: "solana",
    logoUrl: "https://coin-images.coingecko.com/coins/images/4128/small/solana.png",
  },
  {
    symbol: "EURC",
    name: "Circle Euro Coin",
    mint: "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
    decimals: 6,
    coingeckoId: "euro-coin",
    logoUrl: "https://coin-images.coingecko.com/coins/images/26045/small/euro.png",
    isStablecoin: true,
  },
  {
    symbol: "JUP",
    name: "Jupiter",
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    decimals: 6,
    coingeckoId: "jupiter-exchange-solana",
    logoUrl: "https://coin-images.coingecko.com/coins/images/34188/small/jup.png",
  },
  {
    symbol: "BONK",
    name: "Bonk",
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    decimals: 5,
    coingeckoId: "bonk",
    logoUrl: "https://coin-images.coingecko.com/coins/images/28600/small/bonk.jpg",
  },
  {
    symbol: "PYTH",
    name: "Pyth Network",
    mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
    decimals: 6,
    coingeckoId: "pyth-network",
    logoUrl: "https://coin-images.coingecko.com/coins/images/31924/small/pyth.png",
  },
];

export function getCurrency(code: string): FiatCurrency {
  return (
    FIAT_CURRENCIES.find((c) => c.code.toUpperCase() === code.toUpperCase()) ??
    FIAT_CURRENCIES[0]
  );
}

export function getPaymentTokenByMint(mint: string): PaymentToken | undefined {
  return PAYMENT_TOKENS.find((t) => t.mint === mint);
}

export function formatFiat(amount: number, code: string): string {
  const c = getCurrency(code);
  const rounded = Math.abs(amount) >= 100 ? Math.round(amount).toLocaleString("en-US") : amount.toFixed(2);
  return `${c.symbol}${rounded}`;
}
