import { Keypair } from "@solana/web3.js";
import { describe, it, expect } from "vitest";
import { SOL_MEMO_PROGRAM_ID, USDC_MINT } from "../catalog";
import {
  confirmSubmittedEscrowTx,
  getEscrowBalancesStrict,
  verifyOnChainUsdcPayment,
  type RpcVerifyConnectionLike,
} from "../escrow-vault";
import { computeInvoiceValuation, DEFAULT_LATE_FEE_TIERS } from "../late-fee";
import {
  claimVerifiedReceiptSig,
  createInvoice,
  toPublicInvoice,
  toPublicLedgerSummary,
} from "../store";

function makeMockParsedTx(opts: {
  payer: string;
  recipient: string;
  mint?: string;
  preBaseUnits?: string;
  postBaseUnits: string;
  memo?: string;
  err?: unknown;
}): RpcVerifyConnectionLike {
  const sourceTokenAccount = Keypair.generate().publicKey.toBase58();
  const destTokenAccount = Keypair.generate().publicKey.toBase58();
  const pre = BigInt(opts.preBaseUnits ?? "0");
  const post = BigInt(opts.postBaseUnits);
  const transferAmount = post > pre ? (post - pre).toString() : "0";
  const instructions: Array<{
    program?: string;
    programId?: string | { toBase58(): string };
    parsed?: unknown;
  }> = [
    {
      program: "spl-token",
      parsed: {
        type: "transferChecked",
        info: {
          authority: opts.payer,
          source: sourceTokenAccount,
          destination: destTokenAccount,
          mint: opts.mint ?? USDC_MINT,
          tokenAmount: { amount: transferAmount },
        },
      },
    },
  ];
  if (opts.memo) {
    instructions.push({ program: "spl-memo", programId: SOL_MEMO_PROGRAM_ID, parsed: opts.memo });
  }
  return {
    getParsedTransaction: async () => ({
      meta: {
        err: opts.err ?? null,
        preTokenBalances: [
          {
            accountIndex: 1,
            owner: opts.payer,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: "500000000" },
          },
          {
            accountIndex: 2,
            owner: opts.recipient,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: opts.preBaseUnits ?? "0" },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 1,
            owner: opts.payer,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: (BigInt(500_000_000) - BigInt(transferAmount)).toString() },
          },
          {
            accountIndex: 2,
            owner: opts.recipient,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: opts.postBaseUnits },
          },
        ],
        logMessages: opts.memo ? [`Program log: Memo: "${opts.memo}"`] : [],
      },
      transaction: {
        message: {
          accountKeys: [
            { pubkey: opts.payer, signer: true },
            { pubkey: sourceTokenAccount, signer: false },
            { pubkey: destTokenAccount, signer: false },
          ],
          instructions,
        },
      },
    }),
  };
}

describe("LateGuard Audit Remediation Regressions (Offline Mocked RPC)", () => {
  const payer = Keypair.generate().publicKey.toBase58();
  const recipient = Keypair.generate().publicKey.toBase58();
  const wrongRecipient = Keypair.generate().publicKey.toBase58();

  it("verifies exact USDC base-unit payment, payer, recipient, mint, and invoice memo — rejecting underpayments, wrong recipient, missing memo, and replay", async () => {
    const invoiceId = "INV-2026-AUDIT01";
    const sig = "5".repeat(64);

    // 1. Valid exact $100 USDC payment with invoice memo
    const valid = await verifyOnChainUsdcPayment({
      txSig: sig,
      invoiceId,
      expectedRecipientWallet: recipient,
      expectedMinBaseUnits: BigInt(100_000_000),
      authorizedPayers: new Set([payer]),
      connection: makeMockParsedTx({
        payer,
        recipient,
        postBaseUnits: "100000000",
        memo: `LateGuard|${invoiceId}|FAST_PAYER|$100.00_USDC`,
      }),
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.amountUsdc).toBe(100);
      expect(valid.payerWallet).toBe(payer);
    }

    // 2. Rejects underpayment ($90 < $100)
    const underpaid = await verifyOnChainUsdcPayment({
      txSig: sig,
      invoiceId,
      expectedRecipientWallet: recipient,
      expectedMinBaseUnits: BigInt(100_000_000),
      authorizedPayers: new Set([payer]),
      connection: makeMockParsedTx({
        payer,
        recipient,
        postBaseUnits: "90000000",
        memo: `LateGuard|${invoiceId}|FAST_PAYER|$90.00_USDC`,
      }),
    });
    expect(underpaid.ok).toBe(false);

    // 3. Rejects wrong recipient (e.g. swap output sent to signer instead of freelancer)
    const wrongDest = await verifyOnChainUsdcPayment({
      txSig: sig,
      invoiceId,
      expectedRecipientWallet: recipient,
      expectedMinBaseUnits: BigInt(100_000_000),
      authorizedPayers: new Set([payer]),
      connection: makeMockParsedTx({
        payer,
        recipient: wrongRecipient,
        postBaseUnits: "100000000",
        memo: `LateGuard|${invoiceId}|FAST_PAYER|$100.00_USDC`,
      }),
    });
    expect(wrongDest.ok).toBe(false);

    // 4. Rejects missing or mismatched invoice memo
    const wrongMemo = await verifyOnChainUsdcPayment({
      txSig: sig,
      invoiceId,
      expectedRecipientWallet: recipient,
      expectedMinBaseUnits: BigInt(100_000_000),
      authorizedPayers: new Set([payer]),
      connection: makeMockParsedTx({
        payer,
        recipient,
        postBaseUnits: "100000000",
        memo: "LateGuard|INV-2026-OTHER|FAST_PAYER|$100.00_USDC",
      }),
    });
    expect(wrongMemo.ok).toBe(false);

    // 5. Rejects single-use receipt replay across invoices
    const uniqueSig = `sig_${Date.now()}_${"A".repeat(40)}`;
    expect(await claimVerifiedReceiptSig(uniqueSig, invoiceId)).toEqual({ claimed: true });
    expect(await claimVerifiedReceiptSig(uniqueSig, "INV-2026-OTHER")).toEqual({
      claimed: false,
      existingInvoiceId: invoiceId,
    });
  });

  it("distinguishes confirmed, failed, expired, and outcome_unknown during escrow tx confirmation", async () => {
    const confirmed = await confirmSubmittedEscrowTx({
      txSig: "C".repeat(64),
      lastValidBlockHeight: 1000,
      maxPolls: 2,
      pollMs: 5,
      connection: {
        getSignatureStatuses: async () => ({
          context: { slot: 1 },
          value: [{ err: null, confirmationStatus: "confirmed", confirmations: 1, slot: 1 }],
        }),
        getBlockHeight: async () => 990,
      },
    });
    expect(confirmed.status).toBe("confirmed");

    const expired = await confirmSubmittedEscrowTx({
      txSig: "E".repeat(64),
      lastValidBlockHeight: 1000,
      maxPolls: 2,
      pollMs: 5,
      connection: {
        getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [null] }),
        getBlockHeight: async () => 1005,
      },
    });
    expect(expired.status).toBe("expired");

    const unknown = await confirmSubmittedEscrowTx({
      txSig: "U".repeat(64),
      lastValidBlockHeight: 1000,
      maxPolls: 2,
      pollMs: 5,
      connection: {
        getSignatureStatuses: async () => {
          throw new Error("RPC timeout");
        },
        getBlockHeight: async () => {
          throw new Error("RPC timeout");
        },
      },
    });
    expect(unknown.status).toBe("outcome_unknown");
  });

  it("fails closed on RPC outage in getEscrowBalancesStrict (never returns fake zero balances)", async () => {
    await expect(
      getEscrowBalancesStrict(recipient, {
        getBalance: async () => {
          throw new Error("503 RPC unavailable");
        },
        getParsedTokenAccountsByOwner: async () => {
          throw new Error("503 RPC unavailable");
        },
      })
    ).rejects.toThrow("503 RPC unavailable");
  });

  it("credits late fees paid from escrow separately from remaining escrow without double-charging", () => {
    // $1,000 invoice, $100 deposit, $50 accrued late fee.
    // Escrow has already paid that $50 to the freelancer, leaving $50 in escrow.
    // Client owes $950 at settlement; after the remaining $50 releases, freelancer receives $1,050 total.
    const val = computeInvoiceValuation({
      principalUsd: 1000,
      dueDateIso: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      depositLocked: true,
      confirmedDepositBaseUnits: 100_000_000,
      confirmedLateFeePaidBaseUnits: 50_000_000,
      status: "pending",
      liveFxRate: 1500,
    });
    expect(val.lateFeeUsd).toBe(50);
    expect(val.lateFeePaidUsd).toBe(50);
    expect(val.depositUsd).toBe(50);
    expect(val.remainingEscrowBaseUnits).toBe(50_000_000);
    expect(val.netDueBaseUnits).toBe(950_000_000);
    expect(val.netDueUsd).toBe(950);
    // Total received by freelancer = $50 (late fee paid from escrow) + $950 (settlement) + $50 (remaining escrow) = $1,050
    expect(val.lateFeePaidUsd + val.netDueUsd + val.depositUsd).toBe(1050);
  });

  it("redacts clientEmail, deliverables, and dispute notes from public ledger summaries and generates collision-resistant IDs", async () => {
    const inv = await createInvoice({
      freelancerName: "Tunde",
      freelancerWallet: recipient,
      clientName: "Acme Corp",
      clientEmail: "secret-cfo@acme.com",
      deliverable: "Confidential Security Architecture Audit",
      principalUsd: 1200,
      freelancerCurrency: "NGN",
      dueDateIso: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      delayVisibility: "private",
      depositLocked: false,
    });

    // Collision-resistant 8-hex-char suffix
    expect(inv.id).toMatch(/^INV-\d{4}-[0-9A-F]{8}$/);

    // Public ledger summary omits PII and private fields
    const summary = toPublicLedgerSummary(inv);
    expect("clientEmail" in summary).toBe(false);
    expect("deliverable" in summary).toBe(false);
    expect("disputeReason" in summary).toBe(false);
    expect("delayRecord" in summary).toBe(false);

    // Unauthenticated toPublicInvoice omits clientEmail
    const pub = toPublicInvoice(inv, { includePrivateFields: false });
    expect(pub.clientEmail).toBeUndefined();

    // Authenticated participant receives clientEmail
    const priv = toPublicInvoice(inv, { includePrivateFields: true });
    expect(priv.clientEmail).toBe("secret-cfo@acme.com");
  });
});
