<p align="center">
  <img src="public/lateguard-logo.jpg" alt="LateGuard Logo" width="96" />
</p>

<h1 align="center">LateGuard</h1>

<p align="center">
  <strong>Two-Sided Anti-Late-Payment Solana Invoices, USDC Good-Faith Escrow & CoinGecko Liquidity Safety Gate</strong>
</p>

<p align="center">
  <a href="https://lateguard.vercel.app/"><img src="https://img.shields.io/badge/Live_App-lateguard.vercel.app-047857?style=for-the-badge" alt="Live App" /></a>
  <a href="https://x.com/aia_mascot55/status/2132852277941518459?s=20"><img src="https://img.shields.io/badge/Demo_Video-Watch_on_X-0F172A?style=for-the-badge&logo=x" alt="Demo Video" /></a>
  <a href="https://github.com/lagoke10/lateguard"><img src="https://img.shields.io/badge/GitHub-lagoke10%2Flateguard-1D4ED8?style=for-the-badge&logo=github" alt="GitHub" /></a>
  <img src="https://img.shields.io/badge/Track-Consumer_Apps_(CoinGecko_×_Solana)-2563EB?style=for-the-badge" alt="Hackathon Track" />
  <img src="https://img.shields.io/badge/Vitest-9%2F9_Passing-10B981?style=for-the-badge" alt="Tests Passing" />
</p>

> **Long Tail: A CoinGecko API Hackathon on Solana**
>
> **LateGuard** attacks the #1 complaint of global freelancers — **30–60+ day late payments and FX erosion** — while protecting honest clients from non-delivery or unfair slashing. It pairs **per-invoice `AES-256-GCM` USDC Good-Faith Escrow**, **Ed25519 wallet-verified deliverable & anti-stall 72h dispute rules**, **delta-based tiered late fees**, **CoinGecko multi-currency FX delay tracking**, an **on-chain Solana pool liquidity safety gate** (auto-swapped to USDC via Jupiter v1), **dynamic Solana Blinks**, and verifiable **Solana Memo ProofPay receipts**.

---

## Quick Links

| Resource | Link |
| :--- | :--- |
| **Live Production App** | [https://lateguard.vercel.app/](https://lateguard.vercel.app/) |
| **Demo Video (X)** | [Watch on X](https://x.com/aia_mascot55/status/2132852277941518459?s=20) |
| **GitHub Repository** | [https://github.com/lagoke10/lateguard](https://github.com/lagoke10/lateguard) |
| **Create Protected Invoice** | [https://lateguard.vercel.app/create](https://lateguard.vercel.app/create) |
| **ProofPay Reputation Ledger** | [https://lateguard.vercel.app/dashboard](https://lateguard.vercel.app/dashboard) |
| **Dynamic Solana Blink Card** | `https://lateguard.vercel.app/blink/[id]` |
| **Solana Actions Manifest** | `GET https://lateguard.vercel.app/actions.json` |

---

## The Problem vs. Our Solution

| Real-World Freelancer & Client Pain | How LateGuard Solves It |
| :--- | :--- |
| **1. Late Payments Carry Zero Cost:** Static PDF invoices let clients delay 30–60+ days while freelancers in `NGN`, `BRL`, `INR`, `ARS`, `TRY`, or `PHP` silently lose purchasing power to FX drift. | **Pre-Agreed Tiered Late Fees + CoinGecko FX Delay Cost:** Displays live local-currency FX loss since the due date via CoinGecko historical charts and automatically releases pre-agreed USDC late-fee deltas (`+2%` Day 3 → `+5%` Day 7 → `+10%` Day 14) from escrow. |
| **2. Naive Escrow Hurts One Side:** Blind auto-slashing punishes clients if work wasn't delivered; unlimited dispute pauses let dishonest clients stall payment forever; volatile SOL deposits drift before due dates. | **Balanced Two-Sided Safeguards:** Escrow is denominated in **USDC** (zero volatility mismatch, bundled with `0.002 SOL` gas). Slashing stays locked until the **verified freelancer** submits the deliverable. Clients get a **one-time, 72-hour anti-stall Dispute Pause** (never retroactively after the due date) logged publicly on ProofPay. |
| **3. Illiquid Crypto Payments:** Clients paying in thin-liquidity Solana tokens shift massive slippage onto freelancers. | **CoinGecko On-Chain Pool Liquidity Safety Gate:** Screens live Raydium/Orca/Meteora pool TVL and 24h volume (`SAFE`, `CAUTION`, `BLOCKED`) before **Jupiter Swap v1** settles exact `USDC` to the freelancer + anchors a **Solana Memo Fast-Payer receipt**. |

---

## Two-Sided Invoice & Escrow Lifecycle

```mermaid
flowchart TD
    F["Freelancer (/create)"] -->|Sets USD Principal, 10-Fiat FX, Tiers, Optional 10% USDC Escrow| INV["Invoice Created + Dedicated AES-256-GCM Solana Escrow Vault"]
    INV --> C["Client Opens /invoice/[id] or /blink/[id]"]

    C -->|Optional 1-Click Deposit| ESC["Lock USDC Deposit + 0.002 SOL Gas (Verified On-Chain RPC)"]
    F -->|Ed25519 Signed Session| DEL["Mark Deliverable Submitted (Arms Late-Fee Protection)"]

    DEL --> CHECK{"On Time or Disputed?"}
    CHECK -->|Paid On Time via Any Safe Token| SAFE["CoinGecko Pool Safety Gate + Jupiter Swap v1 → USDC + ProofPay Memo (Fast Payer)"]
    CHECK -->|Client Needs Revisions (Before Due Date / <=48h Post-Delivery)| DISP["One-Time 72h Dispute Pause (Logged on ProofPay → Auto-Resumes After 72h)"]
    CHECK -->|Overdue & Undisputed| CRON["Authenticated Cron / Evaluator + Owner-Checked Redis Lock"]
    CRON -->|Delta Release: Day 3 (+2%) → Day 7 (+5%) → Day 14 (+10%)| PAY["Auto-Release Unpaid USDC Late-Fee Delta to Freelancer"]
    F -->|Ed25519 Signed Cancellation| REF["Cancel & Refund 100% Strictly to Recorded Client Wallet"]
```

---

## Product Screenshots

| Overview & Live Contract Feed | Overdue Invoice + CoinGecko Liquidity Safety Gate |
| :---: | :---: |
| ![LateGuard Overview](docs/screenshots/01-landing-overview.png) | ![LateGuard Overdue Invoice & Safety Gate](docs/screenshots/02-overdue-invoice-safety-gate.png) |

| USDC Gas-Bundled Escrow & 72h Dispute Protection | Dynamic Solana Blink (`/blink/[id]`) |
| :---: | :---: |
| ![LateGuard Escrow & 72h Dispute Protection](docs/screenshots/03-escrow-dispute-72h.png) | ![LateGuard Dynamic Solana Blink](docs/screenshots/04-blink-proofpay.png) |

---

## Security & Two-Sided Fairness Architecture

- **Ed25519 Wallet Ownership Sessions (`/api/auth/nonce`, `/api/auth/verify`):** Sensitive actions verify Solana wallet ownership via signed challenges stored in HMAC-signed HttpOnly cookies:
  - Only the **verified freelancer wallet** can `mark_delivered` or `cancel_refund`.
  - Only the **verified client wallet** (never the freelancer) can open or lift a Dispute Pause.
  - Escrow refunds on cancellation are strictly locked to the recorded `clientWallet` that funded the deposit — preventing unauthorized refund redirection.
- **Anti-Stall 72-Hour One-Time Dispute Pause (`canOpenDisputePause` / `isDisputePauseActive`):**
  - Limited to **one** 72-hour review window per invoice (`disputeExpiresAtIso`), requiring a concrete reason (min 10 chars) permanently appended to `disputeHistory` on ProofPay.
  - **Blocks retroactive stalling:** Cannot be opened after the due date has passed (unless within 48 hours of deliverable submission). Auto-expires back to active enforcement after 72 hours.
- **Delta-Based Tiered Late-Fee Release:** Tracks cumulative `lateFeeReleasedUsd` so escalating overdue tiers (`Day 3: +2%`, `Day 7: +5%`, `Day 14: +10%`) release only the unpaid delta (`dueLateFeeUsd - lateFeeReleasedUsd`).
- **On-Chain Transaction Verification (`verifyConfirmedSolanaTx`):** Both `lock_deposit` and `settle` verify confirmed Solana RPC finality (`err === null`, `confirmed` / `finalized`) before updating invoice state or releasing escrow.
- **Authenticated Cron & Atomic Release Locks:** `GET /api/cron/evaluate` requires `CRON_SECRET` in production and acquires an owner-checked per-invoice lock (`SET NX EX` + Lua release in Redis) so concurrent runs can never double-payout.
- **Fail-Closed Escrow Encryption:** Production requires `LATEGUARD_ESCROW_SECRET` (no dev fallback in `NODE_ENV=production`).

---

## How CoinGecko API Is Used

All CoinGecko calls run server-side with TTL caching, input sanitization, and automatic Pro/Demo host fallback.

| CoinGecko Endpoint | Purpose in LateGuard |
| :--- | :--- |
| `GET /api/v3/simple/price?ids=...&vs_currencies=usd,{fiat}` | Live FX across **10 freelancer currencies** (`NGN`, `BRL`, `INR`, `PHP`, `ARS`, `TRY`, `EUR`, `GBP`, `MXN`, `USD`) and real-time pricing for `USDC`, `SOL`, `EURC`, `JUP`, `BONK`, and `PYTH`. |
| `GET /api/v3/coins/usd-coin/market_chart?vs_currency={fiat}&days={days}` | Computes **CoinGecko FX Delay Cost** — exact local-currency purchasing power lost between the invoice due date and today. |
| `GET /api/v3/onchain/networks/solana/tokens/{mint}/pools` | Powers the **CoinGecko Payment Token Safety Gate** — screens live Raydium/Orca/Meteora pool TVL and 24h volume for preset or custom SPL mints, returning `SAFE`, `CAUTION`, or `BLOCKED` before Jupiter swap settlement. |

*Live FX rates, token pricing, and Solana DEX pool liquidity provided by [CoinGecko API](https://www.coingecko.com/en/api?utm_source=lateguard&utm_medium=referral).*

---

## How Solana Is Used

1. **Per-Invoice `AES-256-GCM` USDC Escrow Vault:** Dedicated Solana escrow address per invoice; 1-click deposit bundles the USDC deposit + `0.002 SOL` gas stipend so autonomous late-fee releases never stall for lack of network fees.
2. **Multi-Token Settlement via Jupiter Swap v1:** Clients pay in `USDC` (direct SPL transfer) or any CoinGecko-verified safe Solana token (`SOL`, `EURC`, `JUP`, `BONK`, `PYTH`, or custom SPL mint) auto-swapped into `USDC` directly to the freelancer.
3. **ProofPay On-Chain Solana Memo Receipts (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`):** Anchors immutable settlement and optional public delay records verifiable on Solscan, building portable **Fast Payer** reputation.
4. **Dynamic Solana Actions & Blinks v2.1.3 (`/actions.json`, `/api/actions/pay/[id]`, `/blink/[id]`):** Dynamically recalculates `Principal + Live Accrued Late Fee` whenever a client opens the payment link.

---

## Public API & Cron Endpoints (`curl`)

```bash
# Check live CoinGecko Solana pool safety for any SPL mint (e.g. BONK)
curl -s "https://lateguard.vercel.app/api/token-safety?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" | jq '{symbol, safetyLevel, poolTvlUsd, volume24hUsd}'

# Solana Actions Discovery & Dynamic Invoice Blink
curl -s https://lateguard.vercel.app/actions.json | jq .
curl -s https://lateguard.vercel.app/api/actions/pay/INV-2026-1234 | jq .

# Authenticated Late-Fee Evaluator (External 1-Min / 5-Min Cron)
curl -s -H "Authorization: Bearer $CRON_SECRET" https://lateguard.vercel.app/api/cron/evaluate | jq .
```

---

## Local Setup & Automated Verification (Under 60 Seconds)

### Prerequisites
- **Node.js 20+** and **npm**
- A **CoinGecko API Key** ([coingecko.com/en/api](https://www.coingecko.com/en/api))

### 1. Clone, Clean Install & Configure
`.npmrc` includes `legacy-peer-deps=true` for reproducible `npm ci` installs on React 19:
```bash
git clone https://github.com/lagoke10/lateguard.git
cd lateguard
npm ci
cp .env.example .env.local
```

```env
COINGECKO_API_KEY=your_coingecko_api_key_here
COINGECKO_API_BASE=https://pro-api.coingecko.com/api/v3
SOLANA_RPC_URL=https://solana-rpc.publicnode.com
LATEGUARD_ESCROW_SECRET=replace_with_a_long_random_32_plus_char_secret
CRON_SECRET=replace_with_a_random_cron_secret

# Optional — Upstash Redis (KV) for serverless persistence & distributed locks
# KV_REST_API_URL=
# KV_REST_API_TOKEN=
```

### 2. Run Automated Tests (`9/9` Passing) & Start
```bash
npm test                                  # 2 files, 9/9 Vitest tests passing
npx tsc --noEmit --incremental false      # 0 TypeScript errors
npm run build                             # Production Next.js build (15 routes)
npm run dev                               # http://localhost:3000
```

---

## 2-Minute Judge Walkthrough

1. **Create a Protected Invoice (`/create`):** Connect Wallet A (Freelancer), enter USD principal, choose a local currency (`NGN`, `INR`, `BRL`, `EUR`, etc.), pick a future due date (or **"Demo: 10 days overdue"** to inspect overdue FX drift & late-fee tiers immediately), and click **Create Invoice**.
2. **Freelancer Controls (`/invoice/[id]`):** With Wallet A connected, copy the Invoice or Blink link and click **Mark Deliverable Submitted** (triggers 1-click Ed25519 wallet verification to arm late-fee protection).
3. **Client Checkout & CoinGecko Safety Gate:** Open `/invoice/[id]` in an incognito window (or Wallet B). Click `USDC`, `SOL`, `JUP`, `BONK`, or paste an illiquid custom SPL mint to see live CoinGecko pool TVL & safety verdicts (`SAFE` / `CAUTION` / `BLOCKED`) + Jupiter swap routing.
4. **Anti-Stall 72h Dispute & Gas-Bundled Escrow (`Escrow & Protections` tab):** Inspect the 1-click USDC + `0.002 SOL` gas deposit, test the one-time 72h Dispute Pause rules (verifying retroactive overdue pauses and freelancer self-pauses are blocked), and open `/blink/[id]` + `/dashboard`.

---

## Tech Stack
- **Framework:** Next.js 15 (App Router, TypeScript), Tailwind CSS, Vitest (`9/9` late-fee, escrow crypto, anti-stall dispute, lock & Ed25519 auth tests)
- **Market & Liquidity Data:** CoinGecko API (`simple/price`, `coins/usd-coin/market_chart`, Solana On-Chain DEX pools)
- **Solana & Execution:** `@solana/web3.js`, `@solana/wallet-adapter-react`, Jupiter Swap API v1, Solana Memo Program, Solana Actions v2.1.3, `AES-256-GCM` Escrow Vaults
- **Persistence:** Upstash Redis REST (`KV_REST_API_*`) with Lua owner-checked locking + local `.lateguard-data` fallback
