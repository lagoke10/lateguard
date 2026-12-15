<p align="center">
  <img src="public/lateguard-logo.jpg" alt="LateGuard Logo" width="88" />
</p>

# LateGuard — Two-Sided Anti-Late-Payment Solana Invoices & ProofPay Ledger

> **Long Tail: A CoinGecko API Hackathon on Solana**
>
> Stop chasing 60-day late freelancer invoices — while protecting clients from non-delivery. **LateGuard** pairs **USDC Good-Faith Deposit Escrow**, **Deliverable Confirmation & Client Dispute Pause**, **100% Cancel-and-Refund**, **CoinGecko multi-currency FX delay tracking**, an **on-chain payment token liquidity safety gate** (auto-swapped to USDC via Jupiter), **dynamic Solana Blinks**, and verifiable **Solana Memo Fast-Payer receipts**.

---

## The Problem (Why Freelancers Lose Money Chasing Late Payouts)

Late payments (30–60+ days) are the #1 complaint among global freelancers and remote contractors — especially when billing international clients from Nigeria (`NGN`), Brazil (`BRL`), India (`INR`), Argentina (`ARS`), Turkey (`TRY`), or the Philippines (`PHP`):
- **Zero Financial Cost to Delaying:** Static PDF invoices don't enforce pre-agreed late fees or show the real purchasing-power loss caused by FX drift while waiting.
- **One-Sided Escrow Fails Both Sides:** Volatile SOL deposits lose value before due dates, and blind auto-slashing without delivery confirmation or a dispute pause is unfair to clients.
- **Illiquid Crypto Payments:** Clients paying in random Solana tokens can pass thin-liquidity slippage risk onto the freelancer without an automated liquidity safety check.

---

## How the Two-Sided Model Works

1. **Create Protected Invoice (`/create`):** Freelancer sets principal in USD, their local currency (10 fiats), tiered late-fee schedule (`+2%` / `+5%` / `+10%`), optional **USDC Good-Faith Deposit** (`0%–50%`), and **Public or Private** delay visibility. Zero mock data — every invoice gets a real `AES-256-GCM` encrypted Solana Escrow Vault.
2. **USDC Escrow (Zero Volatility Mismatch):** Client locks the optional Good-Faith Deposit directly in **USDC** (credited toward final settlement if paid on time).
3. **Deliverable Confirmation + Anti-Stall 72h Client Dispute Pause:**
   - Automatic late-fee release stays **paused until the verified freelancer wallet marks the deliverable submitted** (Ed25519 Solana sign-in).
   - If the deliverable needs revisions, the verified client wallet can open a **one-time, 72-hour Dispute Pause** before the due date (or within 48h of deliverable submission) with a logged reason on ProofPay — protecting honest clients without letting bad actors stall forever.
   - Tiered late-fee releases pay only the **unpaid delta** across Day 3 (`+2%`), Day 7 (`+5%`), and Day 14 (`+10%`), guarded by owner-checked per-invoice locks and `CRON_SECRET`.
   - If the contract is cancelled by the verified freelancer, **Cancel & Refund 100%** returns the client's locked USDC deposit strictly back to the original recorded client wallet.
4. **Pay in Any Safe Solana Token + ProofPay Memo:** CoinGecko On-Chain API screens live Raydium/Orca/Meteora pool liquidity (`SAFE`, `CAUTION`, `BLOCKED`), Jupiter Swap v1 settles into `USDC`, and a Solana Memo anchors a verifiable **Fast Payer** receipt on Solscan.

---

## Screenshots

| Overview & Live Contract Feed | Overdue Invoice + CoinGecko Liquidity Safety Gate |
| :---: | :---: |
| ![LateGuard Overview](docs/screenshots/01-landing-overview.png) | ![LateGuard Overdue Invoice & Safety Gate](docs/screenshots/02-overdue-invoice-safety-gate.png) |

---

## How CoinGecko API Is Used

| CoinGecko Endpoint | Purpose in LateGuard |
|---|---|
| `GET /api/v3/simple/price?ids=...&vs_currencies=usd,{fiat}` | Live multi-currency FX rates across 10 freelancer currencies (`NGN`, `BRL`, `INR`, `PHP`, `ARS`, `TRY`, `EUR`, `GBP`, `MXN`, `USD`) and fair token pricing for `USDC`, `SOL`, `EURC`, `JUP`, `BONK`, and `PYTH` |
| `GET /api/v3/coins/usd-coin/market_chart?vs_currency={fiat}&days={days}` | Computes real **CoinGecko FX Delay Cost** — measuring exact local-currency purchasing power lost between the invoice due date and today |
| `GET /api/v3/onchain/networks/solana/tokens/{mint}/pools` | Powers the **CoinGecko Payment Token Safety Gate** — screens live Raydium/Orca/Meteora pool TVL and 24h volume for preset or custom SPL mints, returning `SAFE`, `CAUTION`, or `BLOCKED` before Jupiter swap settlement |

*All CoinGecko requests are proxied server-side with TTL caching so API keys never reach the browser. Live FX, token pricing & Solana pool liquidity provided by [CoinGecko API](https://www.coingecko.com/en/api?utm_source=lateguard&utm_medium=referral).*

---

## How Solana Is Used

1. **USDC Good-Faith Deposit Escrow Vault (`AES-256-GCM`):** Each invoice provisions a dedicated Solana escrow address holding USDC (zero SOL volatility mismatch), with 24/7 overdue late-fee release (`/api/cron/evaluate`) and 1-click **100% Client Refund** on cancellation.
2. **Non-Custodial Multi-Token Settlement via Jupiter Swap v1:** Clients connect Phantom or Solflare (`@solana/wallet-adapter-react`), pick any CoinGecko-verified safe Solana token (`USDC`, `SOL`, `EURC`, `JUP`, `BONK`, `PYTH`, or custom SPL mint), and settle directly into `USDC`.
3. **On-Chain Solana Memo ProofPay Receipts (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`):** Every settled invoice anchors an on-chain Solana Memo linked directly to Solscan — awarding on-time clients a portable **Fast Payer** badge.
4. **Dynamic Self-Hosted Solana Actions & Blinks (`/actions.json`, `/api/actions/pay/[id]`, `/blink/[id]`):** Spec-compliant Solana Action v2.1.3 links dynamically recalculate **Principal + Live Accrued Late Fee** whenever opened.

---

## Launch Locally (Under 60 Seconds)

### Prerequisites
- **Node.js 20+** and **npm**
- A **CoinGecko API Key** ([coingecko.com/en/api](https://www.coingecko.com/en/api))

### 1. Clone & Install
```bash
git clone https://github.com/lagoke10/lateguard.git
cd lateguard
npm install
```

### 2. Configure `.env.local`
```bash
cp .env.example .env.local
```
```env
COINGECKO_API_KEY=your_coingecko_api_key_here
COINGECKO_API_BASE=https://pro-api.coingecko.com/api/v3
SOLANA_RPC_URL=https://solana-rpc.publicnode.com
LATEGUARD_ESCROW_SECRET=any_long_random_32_plus_char_secret
CRON_SECRET=any_long_random_cron_secret

# Optional (auto-injected by Vercel Upstash Redis integration for serverless persistence)
# KV_REST_API_URL=
# KV_REST_API_TOKEN=
```

### 3. Run Unit Tests (`9/9` Vitest Passing) & Start
```bash
npm run test
npm run dev
```
Open **[http://localhost:3000](http://localhost:3000)** (Create Invoice: `/create` • Ledger: `/dashboard`).

---

## Quick Judge Walkthrough (2 Minutes)

1. **Create a Live Protected Invoice (`/create`):** Enter a client, USD amount, local currency (`NGN`, `INR`, `BRL`, etc.), choose **Public** or **Private** delay visibility, and use **"Demo: 10 days overdue"** to test overdue behavior immediately — zero mock seed data.
2. **Inspect CoinGecko FX Delay Cost & Token Safety Gate (`/invoice/[id]` → `Settle Invoice` tab):** Click `SOL`, `JUP`, `BONK`, or paste any custom SPL mint to see live CoinGecko Raydium/Orca/Meteora pool TVL + Jupiter Swap v1 routing into USDC.
3. **Test Two-Sided Escrow Protections (`Escrow & Protections` tab):** Verify that late-fee release stays blocked until **Mark Deliverable Submitted** is clicked, test **Pause Late-Fee Slashing (Dispute)**, inspect the USDC Escrow Vault address, and test **Cancel & Refund 100%**.
4. **Open Live Solana Blink & Ledger (`/blink/[id]` & `/dashboard`):** Inspect the dynamic Solana Action Blink card and filter contracts on the ProofPay ledger.
