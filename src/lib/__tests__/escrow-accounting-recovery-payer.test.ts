import { Keypair } from "@solana/web3.js";
import { NextRequest } from "next/server";
import { describe, it, expect } from "vitest";
import { SOL_MEMO_PROGRAM_ID, USDC_MINT } from "../catalog";
import {
  broadcastSignedEscrowTx,
  createEncryptedEscrowVault,
  verifyOnChainUsdcPayment,
  type RpcVerifyConnectionLike,
} from "../escrow-vault";
import { computeInvoiceValuation, DEFAULT_LATE_FEE_TIERS } from "../late-fee";
import {
  executeRecoverableEscrowPayout,
  reconcilePendingPayoutsForInvoice,
  type PayoutChainAdapter,
  type PayoutStorageAdapter,
} from "../payout-service";
import {
  addAuthorizedThirdPartyPayer,
  createInvoice,
  getConfirmedLedgerBaseUnits,
  getInvoice,
  listInvoicesFromCloud,
  loadInvoiceFromCloud,
  lockGoodFaithDeposit,
  recordClientAcceptance,
  resolveAuthorizedPayers,
  saveInvoiceToCloud,
  settleInvoice,
  toggleDispute,
  type StoredInvoice,
} from "../store";
import { evaluateInvoiceLateFeeRelease } from "../auto-release-worker";
import { POST as blinkPayPost, GET as blinkPayGet } from "../../app/api/actions/pay/[id]/route";
import { POST as invoiceActionPost } from "../../app/api/invoices/[id]/route";
import { createSessionCookieValue, SESSION_COOKIE_NAME } from "../wallet-auth";

function makeSplTransferMockRpc(opts: {
  feePayer: string;
  transferAuthority: string;
  sourceOwner: string;
  recipient: string;
  amountBaseUnits: string;
  memo: string;
  mint?: string;
}): RpcVerifyConnectionLike {
  const sourceTokenAccount = Keypair.generate().publicKey.toBase58();
  const destTokenAccount = Keypair.generate().publicKey.toBase58();
  const amount = BigInt(opts.amountBaseUnits);

  return {
    getParsedTransaction: async () => ({
      meta: {
        err: null,
        preTokenBalances: [
          {
            accountIndex: 1,
            owner: opts.sourceOwner,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: (amount + BigInt(500_000_000)).toString() },
          },
          {
            accountIndex: 2,
            owner: opts.recipient,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: "0" },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 1,
            owner: opts.sourceOwner,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: "500000000" },
          },
          {
            accountIndex: 2,
            owner: opts.recipient,
            mint: opts.mint ?? USDC_MINT,
            uiTokenAmount: { amount: opts.amountBaseUnits },
          },
        ],
        logMessages: [`Program log: Memo: "${opts.memo}"`],
      },
      transaction: {
        message: {
          accountKeys: [
            { pubkey: opts.feePayer, signer: true },
            { pubkey: sourceTokenAccount, signer: false },
            { pubkey: destTokenAccount, signer: false },
          ],
          instructions: [
            {
              program: "spl-token",
              parsed: {
                type: "transferChecked",
                info: {
                  authority: opts.transferAuthority,
                  source: sourceTokenAccount,
                  destination: destTokenAccount,
                  mint: opts.mint ?? USDC_MINT,
                  tokenAmount: { amount: opts.amountBaseUnits },
                },
              },
            },
            {
              program: "spl-memo",
              programId: SOL_MEMO_PROGRAM_ID,
              parsed: opts.memo,
            },
          ],
        },
      },
    }),
  };
}

function makeInMemoryPayoutEnv(initialInvoice: StoredInvoice) {
  let stored: StoredInvoice = structuredClone(initialInvoice);
  const locks = new Map<string, string>();
  let saveCalls = 0;
  let failNextSave = false;
  let failOnSaveCallNumber: number | null = null;

  const storage: PayoutStorageAdapter = {
    acquireLock: async (invoiceId: string) => {
      if (locks.has(invoiceId)) return null;
      const token = `tok-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      locks.set(invoiceId, token);
      return token;
    },
    releaseLock: async (invoiceId: string, token: string) => {
      if (locks.get(invoiceId) === token) {
        locks.delete(invoiceId);
      }
    },
    loadInvoice: async (id: string) => (id === stored.id ? structuredClone(stored) : undefined),
    saveInvoice: async (inv: StoredInvoice) => {
      saveCalls += 1;
      if (failNextSave) {
        failNextSave = false;
        throw new Error("Simulated Redis write outage");
      }
      if (failOnSaveCallNumber !== null && saveCalls === failOnSaveCallNumber) {
        failOnSaveCallNumber = null;
        throw new Error(`Simulated write failure on save #${saveCalls}`);
      }
      stored = structuredClone(inv);
    },
  };

  return {
    storage,
    getStored: () => structuredClone(stored),
    setFailNextSave: (val: boolean) => {
      failNextSave = val;
    },
    setFailOnSaveCallNumber: (n: number | null) => {
      failOnSaveCallNumber = n;
    },
  };
}

function makeSyntheticInvoice(overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  const freelancer = Keypair.generate().publicKey.toBase58();
  const client = Keypair.generate().publicKey.toBase58();
  const escrow = Keypair.generate().publicKey.toBase58();
  return {
    id: `INV-2026-${Math.random().toString(16).slice(2, 10).toUpperCase()}`,
    freelancerName: "Synthetic Builder",
    freelancerWallet: freelancer,
    clientName: "Synthetic Client",
    clientWallet: client,
    clientAcceptedWallet: client,
    clientAcceptedAtIso: new Date(Date.now() - 86_400_000).toISOString(),
    verifiedFundingWallet: client,
    deliverable: "Synthetic test milestone",
    principalUsd: 1000,
    freelancerCurrency: "NGN",
    dueDateIso: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    createdAtIso: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    tiers: DEFAULT_LATE_FEE_TIERS,
    goodFaithDepositPct: 10,
    delayVisibility: "private",
    status: "pending",
    workDelivered: true,
    disputed: false,
    lateFeeReleased: false,
    depositLocked: true,
    verifiedDepositUsdc: 100,
    escrowVault: createEncryptedEscrowVault(),
    depositTxSig: "D".repeat(64),
    lateFeeReleasedUsd: 0,
    payoutLedger: [],
    ...overrides,
  };
}

describe("Issue 1 — Double-Charged Late Fee & Integer Base-Unit Accounting", () => {
  it("required regression: $1,000 invoice, $100 deposit, $50 accrued late fee already paid from escrow -> client owes $950, freelancer receives $1,050 total", () => {
    const val = computeInvoiceValuation({
      principalUsd: 1000,
      dueDateIso: new Date(Date.now() - 10 * 86_400_000).toISOString(), // Day 10 -> 5% = $50
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      depositLocked: true,
      confirmedDepositBaseUnits: 100_000_000,
      confirmedLateFeePaidBaseUnits: 50_000_000,
      status: "pending",
      liveFxRate: 1500,
    });

    expect(val.principalBaseUnits).toBe(1_000_000_000);
    expect(val.accruedLateFeeBaseUnits).toBe(50_000_000);
    expect(val.grossTotalBaseUnits).toBe(1_050_000_000);
    expect(val.lateFeePaidBaseUnits).toBe(50_000_000);
    expect(val.unpaidLateFeeBaseUnits).toBe(0);
    expect(val.remainingEscrowBaseUnits).toBe(50_000_000);
    expect(val.netDueBaseUnits).toBe(950_000_000);
    expect(val.netDueUsd).toBe(950);
    expect(val.depositUsd).toBe(50);

    // Freelancer total = $50 (escrow late fee) + $950 (settlement) + $50 (remaining escrow release) = $1,050
    const freelancerTotalBaseUnits =
      val.lateFeePaidBaseUnits + val.netDueBaseUnits + val.remainingEscrowBaseUnits;
    expect(freelancerTotalBaseUnits).toBe(1_050_000_000);
  });

  it("handles unpaid late fees ($0 paid from escrow yet -> $100 remaining escrow, client owes $950, freelancer gets $1,050)", () => {
    const val = computeInvoiceValuation({
      principalUsd: 1000,
      dueDateIso: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      depositLocked: true,
      confirmedDepositBaseUnits: 100_000_000,
      confirmedLateFeePaidBaseUnits: 0,
      status: "pending",
      liveFxRate: 1500,
    });

    expect(val.lateFeePaidBaseUnits).toBe(0);
    expect(val.unpaidLateFeeBaseUnits).toBe(50_000_000);
    expect(val.remainingEscrowBaseUnits).toBe(100_000_000);
    expect(val.netDueBaseUnits).toBe(950_000_000);
    expect(val.netDueUsd).toBe(950);
    expect(val.lateFeePaidBaseUnits + val.netDueBaseUnits + val.remainingEscrowBaseUnits).toBe(
      1_050_000_000
    );
  });

  it("handles partial deposits ($40 deposit, $50 accrued fee, $40 paid from escrow -> $0 remaining escrow, $10 unpaid fee, client owes $1,010, freelancer gets $1,050)", () => {
    const val = computeInvoiceValuation({
      principalUsd: 1000,
      dueDateIso: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      depositLocked: true,
      confirmedDepositBaseUnits: 40_000_000,
      confirmedLateFeePaidBaseUnits: 40_000_000,
      status: "pending",
      liveFxRate: 1500,
    });

    expect(val.remainingEscrowBaseUnits).toBe(0);
    expect(val.unpaidLateFeeBaseUnits).toBe(10_000_000);
    expect(val.netDueBaseUnits).toBe(1_010_000_000);
    expect(val.netDueUsd).toBe(1010);
    expect(val.lateFeePaidBaseUnits + val.netDueBaseUnits + val.remainingEscrowBaseUnits).toBe(
      1_050_000_000
    );
  });

  it("handles multiple fee tiers (Day 14 = 10% = $100 accrued; $20 + $30 paid from escrow -> $50 remaining, client owes $1,000, freelancer gets $1,100)", () => {
    const inv = makeSyntheticInvoice({
      principalUsd: 1000,
      dueDateIso: new Date(Date.now() - 15 * 86_400_000).toISOString(), // Day 15 -> 10% = $100
      depositLocked: true,
      verifiedDepositUsdc: 100,
      payoutLedger: [
        {
          id: "p1",
          operationId: "late-fee:test:tier1",
          kind: "late_fee_release",
          amountUsdc: 20,
          amountBaseUnits: "20000000",
          destinationWallet: "dest",
          status: "confirmed",
          appliedToLedger: true,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
        {
          id: "p2",
          operationId: "late-fee:test:tier2",
          kind: "late_fee_release",
          amountUsdc: 30,
          amountBaseUnits: "30000000",
          destinationWallet: "dest",
          status: "confirmed",
          appliedToLedger: true,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
      ],
    });

    const ledger = getConfirmedLedgerBaseUnits(inv);
    expect(ledger.confirmedDepositBaseUnits).toBe(100_000_000);
    expect(ledger.confirmedLateFeePaidBaseUnits).toBe(50_000_000);

    const val = computeInvoiceValuation({
      principalUsd: inv.principalUsd,
      dueDateIso: inv.dueDateIso,
      tiers: inv.tiers,
      goodFaithDepositPct: inv.goodFaithDepositPct,
      depositLocked: inv.depositLocked,
      confirmedDepositBaseUnits: ledger.confirmedDepositBaseUnits,
      confirmedLateFeePaidBaseUnits: ledger.confirmedLateFeePaidBaseUnits,
      status: inv.status,
      liveFxRate: 1500,
    });

    expect(val.accruedLateFeeBaseUnits).toBe(100_000_000);
    expect(val.lateFeePaidBaseUnits).toBe(50_000_000);
    expect(val.unpaidLateFeeBaseUnits).toBe(50_000_000);
    expect(val.remainingEscrowBaseUnits).toBe(50_000_000);
    expect(val.netDueBaseUnits).toBe(1_000_000_000);
    expect(val.lateFeePaidBaseUnits + val.netDueBaseUnits + val.remainingEscrowBaseUnits).toBe(
      1_100_000_000
    );
  });

  it("returns consistent $950 netDue in Blink GET metadata for the $1,000 / $100 deposit / $50 paid fee invoice", async () => {
    const freelancer = Keypair.generate().publicKey.toBase58();
    const client = Keypair.generate().publicKey.toBase58();
    const inv = await createInvoice({
      freelancerName: "Ada",
      freelancerWallet: freelancer,
      clientName: "Globex",
      deliverable: "Protocol Spec",
      principalUsd: 1000,
      freelancerCurrency: "NGN",
      dueDateIso: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      delayVisibility: "private",
      depositLocked: false,
    });
    await recordClientAcceptance(inv.id, client);
    await lockGoodFaithDeposit(inv.id, {
      txSig: "F".repeat(64),
      asset: "USDC",
      amountUi: 100,
      clientWallet: client,
      receipt: {
        txSig: "F".repeat(64),
        kind: "deposit",
        payerWallet: client,
        destinationWallet: inv.escrowVault.publicKey,
        mint: USDC_MINT,
        amountBaseUnits: "100000000",
        amountUsdc: 100,
        verifiedAtIso: new Date().toISOString(),
      },
    });
    const updated = (await getInvoice(inv.id))!;
    updated.lateFeeReleasedUsd = 50;
    updated.payoutLedger = [
      {
        id: "lf-1",
        operationId: `late-fee:${inv.id}:50000000`,
        kind: "late_fee_release",
        amountUsdc: 50,
        amountBaseUnits: "50000000",
        destinationWallet: freelancer,
        status: "confirmed",
        appliedToLedger: true,
        createdAtIso: new Date().toISOString(),
        updatedAtIso: new Date().toISOString(),
      },
    ];
    await saveInvoiceToCloud(updated);

    const res = await blinkPayGet(
      new NextRequest(`http://localhost/api/actions/pay/${inv.id}`),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { label: string; description: string };
    expect(body.label).toContain("$950.00");
    expect(body.description).toContain("OVERDUE");
  });
});

describe("Issue 2 — Recoverable Refunds & Payouts (Offline Mocked Storage & Chain)", () => {
  it("hard-blocks real Solana RPC broadcasting in test environment", async () => {
    await expect(broadcastSignedEscrowTx(new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /blocked in test environment/i
    );
  });

  it("aborts before broadcasting if durable pre-broadcast storage write fails (broadcastCount === 0)", async () => {
    const inv = makeSyntheticInvoice();
    const env = makeInMemoryPayoutEnv(inv);
    env.setFailNextSave(true);

    let broadcastCount = 0;
    const chain: PayoutChainAdapter = {
      buildAndSign: async () => ({
        txSig: "S".repeat(64),
        serializedTx: new Uint8Array([1, 2, 3]),
        blockhash: "BH1",
        lastValidBlockHeight: 1000,
        amountBaseUnits: 100_000_000,
        amountUsdc: 100,
        destinationWallet: inv.verifiedFundingWallet!,
      }),
      broadcast: async () => {
        broadcastCount += 1;
        return "S".repeat(64);
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    const result = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `cancel-refund:${inv.id}`,
      kind: "cancel_refund",
      storage: env.storage,
      chain,
    });

    expect(result.status).toBe("storage_error");
    expect(broadcastCount).toBe(0);
    expect(env.getStored().payoutLedger?.length ?? 0).toBe(0);
    expect(env.getStored().status).toBe("pending");
  });

  it("handles crash before broadcast (pre-broadcast pending_submit persisted): reconciles without rebroadcasting if confirmed on-chain", async () => {
    const inv = makeSyntheticInvoice({
      status: "refund_pending",
      payoutLedger: [
        {
          id: "attempt-pre-crash",
          operationId: "cancel-refund:crash-case",
          kind: "cancel_refund",
          amountUsdc: 100,
          amountBaseUnits: "100000000",
          destinationWallet: Keypair.generate().publicKey.toBase58(),
          txSig: "C".repeat(64),
          blockhash: "BH_CRASH",
          lastValidBlockHeight: 1000,
          status: "pending_submit",
          appliedToLedger: false,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
      ],
    });
    const env = makeInMemoryPayoutEnv(inv);

    let broadcastCount = 0;
    const chain: PayoutChainAdapter = {
      buildAndSign: async () => {
        throw new Error("Should not build a new tx when reconciling pending_submit");
      },
      broadcast: async () => {
        broadcastCount += 1;
        return "NEW".repeat(22);
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    const res = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: "cancel-refund:crash-case",
      kind: "cancel_refund",
      storage: env.storage,
      chain,
    });

    expect(res.status).toBe("confirmed");
    expect(broadcastCount).toBe(0);
    expect(env.getStored().status).toBe("cancelled");
    expect(env.getStored().payoutLedger?.filter((p) => p.status === "confirmed").length).toBe(1);
    expect(env.getStored().payoutLedger?.[0].appliedToLedger).toBe(true);
  });

  it("handles RPC timeout after submission -> outcome_unknown, reserves funds, blocks second broadcast, then reconciles late confirmation once", async () => {
    const inv = makeSyntheticInvoice();
    const env = makeInMemoryPayoutEnv(inv);

    let broadcastCount = 0;
    let chainState: "unknown" | "confirmed" = "unknown";

    const chain: PayoutChainAdapter = {
      buildAndSign: async () => ({
        txSig: "T".repeat(64),
        serializedTx: new Uint8Array([9, 9, 9]),
        blockhash: "BH_TIMEOUT",
        lastValidBlockHeight: 5000,
        amountBaseUnits: 50_000_000,
        amountUsdc: 50,
        destinationWallet: inv.freelancerWallet,
      }),
      broadcast: async () => {
        broadcastCount += 1;
        throw new Error("RPC socket ETIMEDOUT after send");
      },
      confirm: async () =>
        chainState === "confirmed"
          ? { status: "confirmed" }
          : { status: "outcome_unknown", error: "RPC timeout" },
    };

    // 1. Initial call: persists intent, broadcast times out -> outcome_unknown, funds reserved
    const first = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `late-fee:${inv.id}:50000000`,
      kind: "late_fee_release",
      storage: env.storage,
      chain,
    });
    expect(first.status).toBe("outcome_unknown");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().lateFeeReleasedUsd).toBe(0);
    expect(env.getStored().payoutLedger?.[0].status).toBe("outcome_unknown");

    // 2. Retry while still unknown: MUST NOT broadcast a second transaction!
    const retryWhileUnknown = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `late-fee:${inv.id}:50000000`,
      kind: "late_fee_release",
      storage: env.storage,
      chain,
    });
    expect(retryWhileUnknown.status).toBe("outcome_unknown");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().lateFeeReleasedUsd).toBe(0);

    // 3. Late confirmation arrives -> scheduled reconciliation confirms & applies ledger ONCE
    chainState = "confirmed";
    const reconciled = await reconcilePendingPayoutsForInvoice({
      invoice: env.getStored(),
      storage: env.storage,
      confirm: chain.confirm,
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].status).toBe("confirmed");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().lateFeeReleasedUsd).toBe(50);
    expect(env.getStored().payoutLedger?.filter((p) => p.status === "confirmed").length).toBe(1);

    // 4. Subsequent idempotent call does NOT double-credit or rebroadcast
    const afterConfirm = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `late-fee:${inv.id}:50000000`,
      kind: "late_fee_release",
      storage: env.storage,
      chain,
    });
    expect(afterConfirm.status).toBe("already_applied");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().lateFeeReleasedUsd).toBe(50);
  });

  it("handles definitive expiry -> marks expired, does not apply ledger, and allows a clean replacement retry", async () => {
    const inv = makeSyntheticInvoice({ status: "settlement_pending_escrow" });
    const env = makeInMemoryPayoutEnv(inv);

    let buildCount = 0;
    let broadcastCount = 0;
    const chain: PayoutChainAdapter = {
      buildAndSign: async () => {
        buildCount += 1;
        return {
          txSig: buildCount === 1 ? "E".repeat(64) : "R".repeat(64),
          serializedTx: new Uint8Array([buildCount]),
          blockhash: `BH_${buildCount}`,
          lastValidBlockHeight: 1000 + buildCount * 100,
          amountBaseUnits: 100_000_000,
          amountUsdc: 100,
          destinationWallet: inv.freelancerWallet,
        };
      },
      broadcast: async (raw) => {
        broadcastCount += 1;
        return raw[0] === 1 ? "E".repeat(64) : "R".repeat(64);
      },
      confirm: async ({ txSig }) =>
        txSig === "E".repeat(64)
          ? { status: "expired", error: "Blockhash expired" }
          : { status: "confirmed" },
    };

    // Attempt 1 expires definitively
    const first = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `settle-escrow:${inv.id}`,
      kind: "settlement_escrow_release",
      storage: env.storage,
      chain,
    });
    expect(first.status).toBe("expired");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().status).toBe("settlement_pending_escrow");

    // Attempt 2 builds a fresh replacement tx and confirms
    const second = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `settle-escrow:${inv.id}`,
      kind: "settlement_escrow_release",
      storage: env.storage,
      chain,
    });
    expect(second.status).toBe("confirmed");
    expect(broadcastCount).toBe(2);
    expect(env.getStored().status).toBe("settled");
    expect(env.getStored().payoutLedger?.filter((p) => p.status === "confirmed").length).toBe(1);
    expect(env.getStored().payoutLedger?.find((p) => p.status === "confirmed")?.txSig).toBe(
      "R".repeat(64)
    );

    // Attempt 3 sees the confirmed entry (not the earlier expired one) and returns already_applied
    const third = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `settle-escrow:${inv.id}`,
      kind: "settlement_escrow_release",
      storage: env.storage,
      chain,
    });
    expect(third.status).toBe("already_applied");
    expect(broadcastCount).toBe(2);
  });

  it("recovers from a failed post-confirmation storage write without rebroadcasting and applies ledger exactly once", async () => {
    const inv = makeSyntheticInvoice();
    const env = makeInMemoryPayoutEnv(inv);

    // Save #1 = pending_submit, Save #2 = submitted, Save #3 = confirmed + ledger apply (fail this one!)
    env.setFailOnSaveCallNumber(3);

    let broadcastCount = 0;
    const chain: PayoutChainAdapter = {
      buildAndSign: async () => ({
        txSig: "W".repeat(64),
        serializedTx: new Uint8Array([7]),
        blockhash: "BH_WRITE_FAIL",
        lastValidBlockHeight: 2000,
        amountBaseUnits: 50_000_000,
        amountUsdc: 50,
        destinationWallet: inv.freelancerWallet,
      }),
      broadcast: async () => {
        broadcastCount += 1;
        return "W".repeat(64);
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    // Call 1 broadcasts & confirms on-chain, but post-confirm ledger write throws
    const first = await executeRecoverableEscrowPayout({
      invoiceId: inv.id,
      operationId: `late-fee:${inv.id}:50000000`,
      kind: "late_fee_release",
      storage: env.storage,
      chain,
    });
    expect(first.status).toBe("storage_error");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().lateFeeReleasedUsd).toBe(0);
    expect(env.getStored().payoutLedger?.[0].status).toBe("submitted");

    // Scheduled reconciliation recovers the confirmed tx and applies ledger ONCE without rebroadcasting
    const reconciled = await reconcilePendingPayoutsForInvoice({
      invoice: env.getStored(),
      storage: env.storage,
      confirm: chain.confirm,
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].status).toBe("confirmed");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().lateFeeReleasedUsd).toBe(50);
    expect(env.getStored().payoutLedger?.filter((p) => p.appliedToLedger).length).toBe(1);
  });

  it("prevents overlapping concurrent jobs from creating a second payout", async () => {
    const inv = makeSyntheticInvoice();
    const env = makeInMemoryPayoutEnv(inv);

    let broadcastCount = 0;
    const chain: PayoutChainAdapter = {
      buildAndSign: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return {
          txSig: "L".repeat(64),
          serializedTx: new Uint8Array([4]),
          blockhash: "BH_LOCK",
          lastValidBlockHeight: 3000,
          amountBaseUnits: 100_000_000,
          amountUsdc: 100,
          destinationWallet: inv.verifiedFundingWallet!,
        };
      },
      broadcast: async () => {
        broadcastCount += 1;
        return "L".repeat(64);
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    const [r1, r2] = await Promise.all([
      executeRecoverableEscrowPayout({
        invoiceId: inv.id,
        operationId: `cancel-refund:${inv.id}`,
        kind: "cancel_refund",
        storage: env.storage,
        chain,
      }),
      executeRecoverableEscrowPayout({
        invoiceId: inv.id,
        operationId: `cancel-refund:${inv.id}`,
        kind: "cancel_refund",
        storage: env.storage,
        chain,
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(["confirmed", "locked"]);
    expect(broadcastCount).toBe(1);
    expect(env.getStored().status).toBe("cancelled");
    expect(env.getStored().payoutLedger?.filter((p) => p.status === "confirmed").length).toBe(1);
  });

  it("reconciles pending cancel_refund and settlement_escrow_release during scheduled reconciliation", async () => {
    const refundInv = makeSyntheticInvoice({
      status: "refund_pending",
      payoutLedger: [
        {
          id: "ref-1",
          operationId: "cancel-refund:sched-1",
          kind: "cancel_refund",
          amountUsdc: 100,
          amountBaseUnits: "100000000",
          destinationWallet: Keypair.generate().publicKey.toBase58(),
          txSig: "Q".repeat(64),
          blockhash: "BH_REF",
          lastValidBlockHeight: 4000,
          status: "outcome_unknown",
          appliedToLedger: false,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
      ],
    });
    const refundEnv = makeInMemoryPayoutEnv(refundInv);

    const refRes = await reconcilePendingPayoutsForInvoice({
      invoice: refundEnv.getStored(),
      storage: refundEnv.storage,
      confirm: async () => ({ status: "confirmed" }),
    });
    expect(refRes).toHaveLength(1);
    expect(refRes[0].status).toBe("confirmed");
    expect(refundEnv.getStored().status).toBe("cancelled");

    const settleInv = makeSyntheticInvoice({
      status: "settlement_pending_escrow",
      payoutLedger: [
        {
          id: "set-1",
          operationId: "settle-escrow:sched-2",
          kind: "settlement_escrow_release",
          amountUsdc: 50,
          amountBaseUnits: "50000000",
          destinationWallet: Keypair.generate().publicKey.toBase58(),
          txSig: "M".repeat(64),
          blockhash: "BH_SET",
          lastValidBlockHeight: 4100,
          status: "submitted",
          appliedToLedger: false,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
      ],
    });
    const settleEnv = makeInMemoryPayoutEnv(settleInv);
    const setRes = await reconcilePendingPayoutsForInvoice({
      invoice: settleEnv.getStored(),
      storage: settleEnv.storage,
      confirm: async () => ({ status: "confirmed" }),
    });
    expect(setRes).toHaveLength(1);
    expect(setRes[0].status).toBe("confirmed");
    expect(settleEnv.getStored().status).toBe("settled");
  });

  it("recovers settlement_pending_escrow in the worker even when escrow balance read failed before any payout record existed", async () => {
    const stuckInv = makeSyntheticInvoice({
      status: "settlement_pending_escrow",
      settledTxSig: "V".repeat(64),
      payoutLedger: [], // No payout record created yet because balance read failed during settle!
    });
    const env = makeInMemoryPayoutEnv(stuckInv);

    let broadcastCount = 0;
    const settlementChain: PayoutChainAdapter = {
      buildAndSign: async () => ({
        txSig: "H".repeat(64),
        serializedTx: new Uint8Array([8]),
        blockhash: "BH_RECOVER",
        lastValidBlockHeight: 9000,
        amountBaseUnits: 50_000_000,
        amountUsdc: 50,
        destinationWallet: stuckInv.freelancerWallet,
      }),
      broadcast: async () => {
        broadcastCount += 1;
        return "H".repeat(64);
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    // Tick 1: balance read still fails -> invoice stays settlement_pending_escrow, 0 broadcasts
    await expect(
      evaluateInvoiceLateFeeRelease(env.getStored(), {
        storage: env.storage,
        getBalances: async () => {
          throw new Error("RPC balance read unavailable");
        },
        settlementChain,
      })
    ).rejects.toThrow("RPC balance read unavailable");
    expect(broadcastCount).toBe(0);
    expect(env.getStored().status).toBe("settlement_pending_escrow");

    // Tick 2: RPC recovers -> worker picks up settlement_pending_escrow, executes payout, finalizes to settled
    const res = await evaluateInvoiceLateFeeRelease(env.getStored(), {
      storage: env.storage,
      getBalances: async () => ({ usdc: 50, sol: 0.01 }),
      settlementChain,
    });
    expect(res.actionTaken).toBe("released_onchain");
    expect(broadcastCount).toBe(1);
    expect(env.getStored().status).toBe("settled");
    expect(env.getStored().payoutLedger?.filter((p) => p.status === "confirmed").length).toBe(1);
  });

  it("finalizes a paid settlement_pending_escrow invoice with 0 USDC and 0.002 SOL leftover gas without building, signing, or broadcasting a tx, and preserves settledAtIso across repeated scheduler runs", async () => {
    const paidInv = makeSyntheticInvoice({
      status: "settlement_pending_escrow",
      settledTxSig: "P".repeat(64),
      payoutLedger: [],
    });
    const env = makeInMemoryPayoutEnv(paidInv);

    let buildCount = 0;
    let broadcastCount = 0;
    const forbiddenChain: PayoutChainAdapter = {
      buildAndSign: async () => {
        buildCount += 1;
        throw new Error("Must not build/sign a USDC payout when escrow holds 0 USDC");
      },
      broadcast: async () => {
        broadcastCount += 1;
        throw new Error("Must not broadcast when escrow holds 0 USDC");
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    // Run 1: 0 USDC, 0.002 SOL leftover gas -> finalizes to settled cleanly with 0 builds / 0 broadcasts
    const run1 = await evaluateInvoiceLateFeeRelease(env.getStored(), {
      storage: env.storage,
      getBalances: async () => ({ usdc: 0, sol: 0.002 }),
      settlementChain: forbiddenChain,
    });
    expect(run1.actionTaken).toBe("released_onchain");
    expect(buildCount).toBe(0);
    expect(broadcastCount).toBe(0);

    const afterRun1 = env.getStored();
    expect(afterRun1.status).toBe("settled");
    expect(typeof afterRun1.settledAtIso).toBe("string");
    expect(afterRun1.payoutLedger?.length ?? 0).toBe(0);
    const originalSettledAt = afterRun1.settledAtIso!;

    // Small delay to ensure any accidental timestamp overwrite would differ
    await new Promise((r) => setTimeout(r, 15));

    // Run 2 & Run 3 (repeated scheduler ticks): preserve original settledAtIso and create no duplicate ledger entries
    const run2 = await evaluateInvoiceLateFeeRelease(env.getStored(), {
      storage: env.storage,
      getBalances: async () => ({ usdc: 0, sol: 0.002 }),
      settlementChain: forbiddenChain,
    });
    const run3 = await evaluateInvoiceLateFeeRelease(env.getStored(), {
      storage: env.storage,
      getBalances: async () => ({ usdc: 0, sol: 0.002 }),
      settlementChain: forbiddenChain,
    });
    expect(run2.actionTaken).toBe("already_released");
    expect(run3.actionTaken).toBe("already_released");
    expect(buildCount).toBe(0);
    expect(broadcastCount).toBe(0);
    expect(env.getStored().status).toBe("settled");
    expect(env.getStored().settledAtIso).toBe(originalSettledAt);
    expect(env.getStored().payoutLedger?.length ?? 0).toBe(0);
  });

  it("keeps settlement_pending_escrow pending when balance read fails or an existing payout is outcome_unknown, and runs normal payout recovery when USDC remains", async () => {
    // Case A: unresolved outcome_unknown payout attempt -> MUST remain pending even if balance read would return 0 USDC
    const unresolvedInv = makeSyntheticInvoice({
      status: "settlement_pending_escrow",
      settledTxSig: "U".repeat(64),
      payoutLedger: [
        {
          id: "unresolved-settle",
          operationId: "settle-escrow:unresolved-case",
          kind: "settlement_escrow_release",
          amountUsdc: 50,
          amountBaseUnits: "50000000",
          destinationWallet: Keypair.generate().publicKey.toBase58(),
          txSig: "X".repeat(64),
          blockhash: "BH_UNK",
          lastValidBlockHeight: 9999,
          status: "outcome_unknown",
          appliedToLedger: false,
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
      ],
    });
    const unresolvedEnv = makeInMemoryPayoutEnv(unresolvedInv);

    const unresolvedRes = await evaluateInvoiceLateFeeRelease(unresolvedEnv.getStored(), {
      storage: unresolvedEnv.storage,
      getBalances: async () => ({ usdc: 0, sol: 0.002 }),
      confirm: async () => ({ status: "outcome_unknown", error: "Still pending on RPC" }),
    });
    expect(unresolvedRes.actionTaken).toBe("locked");
    expect(unresolvedEnv.getStored().status).toBe("settlement_pending_escrow");

    // Case B: vault with remaining USDC (25 USDC + 0.002 SOL) follows the normal payout recovery path
    const remainingUsdcInv = makeSyntheticInvoice({
      status: "settlement_pending_escrow",
      settledTxSig: "R".repeat(64),
      payoutLedger: [],
    });
    const remainingEnv = makeInMemoryPayoutEnv(remainingUsdcInv);
    let broadcastCount = 0;
    const normalChain: PayoutChainAdapter = {
      buildAndSign: async () => ({
        txSig: "N".repeat(64),
        serializedTx: new Uint8Array([5]),
        blockhash: "BH_NORMAL",
        lastValidBlockHeight: 8888,
        amountBaseUnits: 25_000_000,
        amountUsdc: 25,
        destinationWallet: remainingUsdcInv.freelancerWallet,
      }),
      broadcast: async () => {
        broadcastCount += 1;
        return "N".repeat(64);
      },
      confirm: async () => ({ status: "confirmed" }),
    };

    const normalRes = await evaluateInvoiceLateFeeRelease(remainingEnv.getStored(), {
      storage: remainingEnv.storage,
      getBalances: async () => ({ usdc: 25, sol: 0.002 }),
      settlementChain: normalChain,
    });
    expect(normalRes.actionTaken).toBe("released_onchain");
    expect(broadcastCount).toBe(1);
    expect(remainingEnv.getStored().status).toBe("settled");
    expect(remainingEnv.getStored().payoutLedger?.filter((p) => p.status === "confirmed").length).toBe(1);
  });

  it("fails closed in production storage when Redis is absent instead of falling back to memory/disk", async () => {
    const inv = makeSyntheticInvoice();
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const prevKvUrl = process.env.KV_REST_API_URL;
    const prevKvToken = process.env.KV_REST_API_TOKEN;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      delete process.env.KV_REST_API_URL;
      delete process.env.KV_REST_API_TOKEN;

      await expect(saveInvoiceToCloud(inv)).rejects.toThrow(/DURABLE_STORAGE_REQUIRED/);
      await expect(loadInvoiceFromCloud(inv.id)).rejects.toThrow(/DURABLE_STORAGE_REQUIRED/);
      await expect(listInvoicesFromCloud()).rejects.toThrow(/DURABLE_STORAGE_REQUIRED/);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
      if (prevUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
      if (prevKvUrl !== undefined) process.env.KV_REST_API_URL = prevKvUrl;
      if (prevKvToken !== undefined) process.env.KV_REST_API_TOKEN = prevKvToken;
    }
  });
});

describe("Issue 3 — Authorized Payer Binding, Immutable Refund Destination & Legacy Fail-Closed", () => {
  const freelancer = Keypair.generate().publicKey.toBase58();
  const acceptedClient = Keypair.generate().publicKey.toBase58();
  const authorizedThirdParty = Keypair.generate().publicKey.toBase58();
  const attacker = Keypair.generate().publicKey.toBase58();

  it("verifies accepted client and explicitly authorized third-party payer against SPL transfer authority & source owner, rejecting spoofed or missing authorization", async () => {
    const invoiceId = "INV-2026-PAYER01";
    const memo = `LateGuard|${invoiceId}|SETTLE|$950.00_USDC`;
    const txSig = "P".repeat(64);

    // 1. Missing payer authorization fails closed
    const missingAuth = await verifyOnChainUsdcPayment({
      txSig,
      invoiceId,
      expectedRecipientWallet: freelancer,
      expectedMinBaseUnits: BigInt(950_000_000),
      authorizedPayers: new Set(),
      connection: makeSplTransferMockRpc({
        feePayer: acceptedClient,
        transferAuthority: acceptedClient,
        sourceOwner: acceptedClient,
        recipient: freelancer,
        amountBaseUnits: "950000000",
        memo,
      }),
    });
    expect(missingAuth.ok).toBe(false);
    if (!missingAuth.ok) expect(missingAuth.error).toContain("PAYER_AUTHORIZATION_REQUIRED");

    // 2. Accepted client passes
    const clientOk = await verifyOnChainUsdcPayment({
      txSig,
      invoiceId,
      expectedRecipientWallet: freelancer,
      expectedMinBaseUnits: BigInt(950_000_000),
      authorizedPayers: new Set([acceptedClient]),
      connection: makeSplTransferMockRpc({
        feePayer: acceptedClient,
        transferAuthority: acceptedClient,
        sourceOwner: acceptedClient,
        recipient: freelancer,
        amountBaseUnits: "950000000",
        memo,
      }),
    });
    expect(clientOk.ok).toBe(true);
    if (clientOk.ok) expect(clientOk.payerWallet).toBe(acceptedClient);

    // 3. Explicitly authorized third-party payer passes
    const thirdPartyOk = await verifyOnChainUsdcPayment({
      txSig,
      invoiceId,
      expectedRecipientWallet: freelancer,
      expectedMinBaseUnits: BigInt(950_000_000),
      authorizedPayers: new Set([acceptedClient, authorizedThirdParty]),
      connection: makeSplTransferMockRpc({
        feePayer: authorizedThirdParty,
        transferAuthority: authorizedThirdParty,
        sourceOwner: authorizedThirdParty,
        recipient: freelancer,
        amountBaseUnits: "950000000",
        memo,
      }),
    });
    expect(thirdPartyOk.ok).toBe(true);
    if (thirdPartyOk.ok) expect(thirdPartyOk.payerWallet).toBe(authorizedThirdParty);

    // 4. Unauthorized transfer authority / source owner is rejected even if feePayer is acceptedClient!
    const spoofedAuthority = await verifyOnChainUsdcPayment({
      txSig,
      invoiceId,
      expectedRecipientWallet: freelancer,
      expectedMinBaseUnits: BigInt(950_000_000),
      authorizedPayers: new Set([acceptedClient]),
      connection: makeSplTransferMockRpc({
        feePayer: acceptedClient,
        transferAuthority: attacker,
        sourceOwner: attacker,
        recipient: freelancer,
        amountBaseUnits: "950000000",
        memo,
      }),
    });
    expect(spoofedAuthority.ok).toBe(false);
    if (!spoofedAuthority.ok) expect(spoofedAuthority.error).toContain("PAYER_NOT_AUTHORIZED");

    // 5. Rejects split/decoy transfer where authorized payer sends 1 base unit elsewhere
    //    while an unauthorized attacker funds the actual $950 USDC transfer to the recipient!
    const clientAta = Keypair.generate().publicKey.toBase58();
    const attackerAta = Keypair.generate().publicKey.toBase58();
    const decoyDestAta = Keypair.generate().publicKey.toBase58();
    const recipientAta = Keypair.generate().publicKey.toBase58();
    const decoySplitRes = await verifyOnChainUsdcPayment({
      txSig,
      invoiceId,
      expectedRecipientWallet: freelancer,
      expectedMinBaseUnits: BigInt(950_000_000),
      authorizedPayers: new Set([acceptedClient]),
      connection: {
        getParsedTransaction: async () => ({
          meta: {
            err: null,
            preTokenBalances: [
              { accountIndex: 1, owner: acceptedClient, mint: USDC_MINT, uiTokenAmount: { amount: "1000" } },
              { accountIndex: 2, owner: attacker, mint: USDC_MINT, uiTokenAmount: { amount: "950000000" } },
              { accountIndex: 3, owner: attacker, mint: USDC_MINT, uiTokenAmount: { amount: "0" } },
              { accountIndex: 4, owner: freelancer, mint: USDC_MINT, uiTokenAmount: { amount: "0" } },
            ],
            postTokenBalances: [
              { accountIndex: 1, owner: acceptedClient, mint: USDC_MINT, uiTokenAmount: { amount: "999" } },
              { accountIndex: 2, owner: attacker, mint: USDC_MINT, uiTokenAmount: { amount: "0" } },
              { accountIndex: 3, owner: attacker, mint: USDC_MINT, uiTokenAmount: { amount: "1" } },
              { accountIndex: 4, owner: freelancer, mint: USDC_MINT, uiTokenAmount: { amount: "950000000" } },
            ],
            logMessages: [`Program log: Memo: "${memo}"`],
          },
          transaction: {
            message: {
              accountKeys: [
                { pubkey: acceptedClient, signer: true },
                { pubkey: clientAta, signer: false },
                { pubkey: attackerAta, signer: false },
                { pubkey: decoyDestAta, signer: false },
                { pubkey: recipientAta, signer: false },
              ],
              instructions: [
                // Decoy 1-unit transfer by authorized client to attacker (NOT recipient!)
                {
                  program: "spl-token",
                  parsed: {
                    type: "transferChecked",
                    info: {
                      authority: acceptedClient,
                      source: clientAta,
                      destination: decoyDestAta,
                      mint: USDC_MINT,
                      tokenAmount: { amount: "1" },
                    },
                  },
                },
                // Unauthorized $950 transfer by attacker to recipient!
                {
                  program: "spl-token",
                  parsed: {
                    type: "transferChecked",
                    info: {
                      authority: attacker,
                      source: attackerAta,
                      destination: recipientAta,
                      mint: USDC_MINT,
                      tokenAmount: { amount: "950000000" },
                    },
                  },
                },
                {
                  program: "spl-memo",
                  programId: SOL_MEMO_PROGRAM_ID,
                  parsed: memo,
                },
              ],
            },
          },
        }),
      },
    });
    expect(decoySplitRes.ok).toBe(false);
    if (!decoySplitRes.ok) expect(decoySplitRes.error).toContain("PAYER_NOT_AUTHORIZED");
  });

  it("binds verified funding receipt immutably to refund destination and prevents later updates/settlements from overwriting it", async () => {
    const inv = await createInvoice({
      freelancerName: "Tunde",
      freelancerWallet: freelancer,
      clientName: "Acme",
      deliverable: "Escrow Spec",
      principalUsd: 1000,
      freelancerCurrency: "NGN",
      dueDateIso: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      delayVisibility: "private",
      depositLocked: false,
    });

    await recordClientAcceptance(inv.id, acceptedClient);
    const withThirdParty = (await addAuthorizedThirdPartyPayer(inv.id, authorizedThirdParty))!;

    const authorized = resolveAuthorizedPayers(withThirdParty);
    expect(authorized.has(acceptedClient)).toBe(true);
    expect(authorized.has(authorizedThirdParty)).toBe(true);
    expect(authorized.has(attacker)).toBe(false);

    // First verified deposit binds verifiedFundingWallet = acceptedClient
    const funded = (await lockGoodFaithDeposit(inv.id, {
      txSig: "A".repeat(64),
      asset: "USDC",
      amountUi: 100,
      clientWallet: acceptedClient,
      receipt: {
        txSig: "A".repeat(64),
        kind: "deposit",
        payerWallet: acceptedClient,
        destinationWallet: inv.escrowVault.publicKey,
        mint: USDC_MINT,
        amountBaseUnits: "100000000",
        amountUsdc: 100,
        verifiedAtIso: new Date().toISOString(),
      },
    }))!;
    expect(funded.verifiedFundingWallet).toBe(acceptedClient);

    // Subsequent dispute or settlement by third party must NOT overwrite verifiedFundingWallet
    const disputed = (await toggleDispute(inv.id, {
      disputed: true,
      reason: "Testing immutability of refund binding",
      clientWallet: authorizedThirdParty,
    }))!;
    expect(disputed.verifiedFundingWallet).toBe(acceptedClient);

    const settled = (await settleInvoice(inv.id, {
      txSig: "B".repeat(64),
      tokenSymbol: "USDC",
      amountUsd: 900,
      memoAttestation: `LateGuard|${inv.id}|SETTLE|$900.00_USDC`,
      clientWallet: authorizedThirdParty,
    }))!;
    expect(settled.verifiedFundingWallet).toBe(acceptedClient);
  });

  it("enforces payer authorization on Blink POST and browser POST, and fails closed on legacy invoices without verified payer/refund binding", async () => {
    // Legacy-like invoice: no clientAcceptedWallet, no verifiedFundingWallet, no authorizedThirdPartyPayers
    const legacyInv = await createInvoice({
      freelancerName: "Legacy Builder",
      freelancerWallet: freelancer,
      clientName: "Legacy Client",
      deliverable: "Legacy Work",
      principalUsd: 500,
      freelancerCurrency: "NGN",
      dueDateIso: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      delayVisibility: "private",
      depositLocked: false,
    });

    // Blink POST rejects missing payer authorization with 403 (before touching RPC!)
    const blinkMissing = await blinkPayPost(
      new NextRequest(`http://localhost/api/actions/pay/${legacyInv.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: attacker }),
      }),
      { params: Promise.resolve({ id: legacyInv.id }) }
    );
    expect(blinkMissing.status).toBe(403);
    const blinkMissingBody = (await blinkMissing.json()) as { error?: string; message?: string };
    expect(blinkMissingBody.error ?? blinkMissingBody.message).toContain(
      "PAYER_AUTHORIZATION_REQUIRED"
    );

    // Browser POST lock_deposit rejects missing payer authorization with 403 even if request body supplies clientWallet
    const browserMissing = await invoiceActionPost(
      new NextRequest(`http://localhost/api/invoices/${legacyInv.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "lock_deposit",
          txSig: "Z".repeat(64),
          clientWallet: attacker, // informational only!
        }),
      }),
      { params: Promise.resolve({ id: legacyInv.id }) }
    );
    expect(browserMissing.status).toBe(403);

    // Once acceptedClient accepts, Blink POST rejects attacker with 403 PAYER_NOT_AUTHORIZED
    await recordClientAcceptance(legacyInv.id, acceptedClient);
    const blinkUnauth = await blinkPayPost(
      new NextRequest(`http://localhost/api/actions/pay/${legacyInv.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: attacker }),
      }),
      { params: Promise.resolve({ id: legacyInv.id }) }
    );
    expect(blinkUnauth.status).toBe(403);
    const blinkUnauthBody = (await blinkUnauth.json()) as { error?: string; message?: string };
    expect(blinkUnauthBody.error ?? blinkUnauthBody.message).toContain("PAYER_NOT_AUTHORIZED");

    // Legacy invoice with escrow funds but NO verifiedFundingWallet fails closed on cancel_refund (400 REFUND_BINDING_MISSING)
    const legacyFunded = await createInvoice({
      freelancerName: "Legacy Funded",
      freelancerWallet: freelancer,
      clientName: "Legacy Client",
      deliverable: "Legacy Deposit",
      principalUsd: 500,
      freelancerCurrency: "NGN",
      dueDateIso: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      delayVisibility: "private",
      depositLocked: true,
    });
    const lfStored = (await getInvoice(legacyFunded.id))!;
    lfStored.verifiedDepositUsdc = 50;
    lfStored.verifiedFundingWallet = undefined;
    await saveInvoiceToCloud(lfStored);

    const cookieVal = createSessionCookieValue(freelancer);
    const cancelRes = await invoiceActionPost(
      new NextRequest(`http://localhost/api/invoices/${legacyFunded.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${cookieVal}`,
        },
        body: JSON.stringify({ action: "cancel_refund" }),
      }),
      { params: Promise.resolve({ id: legacyFunded.id }) }
    );
    expect(cancelRes.status).toBe(400);
    const cancelBody = (await cancelRes.json()) as { error: string };
    expect(cancelBody.error).toContain("REFUND_BINDING_MISSING");
  });
});
