import { describe, expect, it } from "vitest";
import { computeInvoiceValuation, DEFAULT_LATE_FEE_TIERS } from "../late-fee";
import { createEncryptedEscrowVault, decryptEscrowKeypair } from "../escrow-vault";

describe("LateGuard deterministic late-fee & FX delay engine", () => {
  const baseDueMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const dueDateIso = new Date(baseDueMs).toISOString();

  it("awards FAST_PAYER and $0 late fee when settled on or before due date", () => {
    const val = computeInvoiceValuation({
      principalUsd: 1000,
      dueDateIso,
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      depositLocked: false,
      status: "settled",
      settledAtIso: new Date(baseDueMs - 86400_000).toISOString(),
      liveFxRate: 1500,
    });
    expect(val.daysLate).toBe(0);
    expect(val.appliedLateFeePct).toBe(0);
    expect(val.lateFeeUsd).toBe(0);
    expect(val.netDueUsd).toBe(1000);
    expect(val.reliabilityBadge).toBe("FAST_PAYER");
  });

  it("escalates to +5% late fee and computes FX delay cost when 10 days overdue", () => {
    const val = computeInvoiceValuation({
      principalUsd: 1200,
      dueDateIso,
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 10,
      depositLocked: false,
      status: "pending",
      liveFxRate: 1550,
      dueDateFxRate: 1500,
      nowMs: baseDueMs + 10 * 86400_000,
    });
    expect(val.daysLate).toBe(10);
    expect(val.appliedLateFeePct).toBe(5);
    expect(val.lateFeeUsd).toBe(60);
    expect(val.netDueUsd).toBe(1260);
    expect(val.fxDriftPct).toBeCloseTo(3.33, 1);
    expect(val.fxDelayCostLocal).toBe(60000);
    expect(val.reliabilityBadge).toBe("OVERDUE_ESCALATED");
  });

  it("credits locked good-faith deposit cleanly against final balance", () => {
    const val = computeInvoiceValuation({
      principalUsd: 1000,
      dueDateIso,
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 15,
      depositLocked: true,
      status: "pending",
      liveFxRate: 5.8,
      nowMs: baseDueMs - 2 * 86400_000,
    });
    expect(val.depositUsd).toBe(150);
    expect(val.netDueUsd).toBe(850);
    expect(val.reliabilityBadge).toBe("ON_TRACK");
  });

  it("triggers top +10% late-fee tier after 14+ days overdue", () => {
    const val = computeInvoiceValuation({
      principalUsd: 500,
      dueDateIso,
      tiers: DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: 0,
      depositLocked: false,
      status: "pending",
      liveFxRate: 1,
      nowMs: baseDueMs + 18 * 86400_000,
    });
    expect(val.appliedLateFeePct).toBe(10);
    expect(val.lateFeeUsd).toBe(50);
    expect(val.netDueUsd).toBe(550);
    expect(val.nextTierLabel).toBeNull();
  });

  it("encrypts and decrypts a per-invoice Solana Escrow Vault keypair cleanly with AES-256-GCM", () => {
    const vault = createEncryptedEscrowVault();
    expect(vault.publicKey.length).toBeGreaterThanOrEqual(32);
    const kp = decryptEscrowKeypair(vault);
    expect(kp.publicKey.toBase58()).toBe(vault.publicKey);
  });
});
