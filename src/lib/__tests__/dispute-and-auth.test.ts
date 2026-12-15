import crypto from "crypto";
import { Keypair } from "@solana/web3.js";
import { describe, it, expect } from "vitest";
import {
  acquireInvoiceReleaseLock,
  canOpenDisputePause,
  DISPUTE_WINDOW_HOURS,
  isDisputePauseActive,
  releaseInvoiceReleaseLock,
} from "../store";
import { createWalletChallenge, verifyWalletChallengeSignature } from "../wallet-auth";

describe("LateGuard Anti-Stall Dispute, Locks & Wallet Auth", () => {
  const freelancer = Keypair.generate().publicKey.toBase58();
  const client = Keypair.generate().publicKey.toBase58();
  const stranger = Keypair.generate().publicKey.toBase58();

  it("blocks retroactive dispute pause after due date, freelancer self-pause, short reasons, and repeat pauses", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    const baseInv = {
      status: "pending" as const,
      freelancerWallet: freelancer,
      clientWallet: client,
      disputeUsed: false,
      dueDateIso: "2026-12-25T00:00:00.000Z",
      deliveredAtIso: "2026-12-19T00:00:00.000Z",
    };

    // Valid before due date
    expect(
      canOpenDisputePause(baseInv, client, "Milestone 2 responsive layout needs fixes", now)
    ).toEqual({ ok: true });

    // Freelancer self-pause rejected
    expect(
      canOpenDisputePause(baseInv, freelancer, "Milestone 2 responsive layout needs fixes", now).ok
    ).toBe(false);

    // Stranger wallet rejected when clientWallet is recorded
    expect(
      canOpenDisputePause(baseInv, stranger, "Milestone 2 responsive layout needs fixes", now).ok
    ).toBe(false);

    // Short reason rejected
    expect(canOpenDisputePause(baseInv, client, "wait", now).ok).toBe(false);

    // Second pause rejected once used
    expect(
      canOpenDisputePause(
        { ...baseInv, disputeUsed: true },
        client,
        "Trying to pause a second time to stall",
        now
      ).ok
    ).toBe(false);

    // Retroactive pause 5 days after due date (and >48h after delivery) rejected
    const overdueNow = Date.parse("2026-12-30T12:00:00.000Z");
    expect(
      canOpenDisputePause(baseInv, client, "Trying to pause after ghosting past due date", overdueNow)
        .ok
    ).toBe(false);

    // Pause within 48h of late delivery is allowed
    const recentDeliveryInv = {
      ...baseInv,
      dueDateIso: "2026-12-25T00:00:00.000Z",
      deliveredAtIso: "2026-12-29T18:00:00.000Z",
    };
    expect(
      canOpenDisputePause(
        recentDeliveryInv,
        client,
        "Work was just submitted yesterday, reviewing deliverable now",
        overdueNow
      )
    ).toEqual({ ok: true });
  });

  it("auto-expires the 72h dispute pause once disputeExpiresAtIso passes", () => {
    const opened = Date.parse("2026-12-20T00:00:00.000Z");
    const expires = opened + DISPUTE_WINDOW_HOURS * 60 * 60 * 1000;
    const inv = {
      disputed: true,
      disputeExpiresAtIso: new Date(expires).toISOString(),
    };

    expect(isDisputePauseActive(inv, opened + 1000)).toBe(true);
    expect(isDisputePauseActive(inv, expires + 1000)).toBe(false);
  });

  it("enforces owner-checked per-invoice release locks against concurrent duplicate payouts", async () => {
    const id = `INV-LOCK-${Date.now()}`;
    const tok1 = await acquireInvoiceReleaseLock(id, 30);
    expect(tok1).toBeTruthy();

    // Concurrent acquire blocked
    const tok2 = await acquireInvoiceReleaseLock(id, 30);
    expect(tok2).toBeNull();

    // Wrong owner token cannot release
    await releaseInvoiceReleaseLock(id, "wrong-token");
    expect(await acquireInvoiceReleaseLock(id, 30)).toBeNull();

    // Correct owner releases cleanly
    await releaseInvoiceReleaseLock(id, tok1!);
    const tok3 = await acquireInvoiceReleaseLock(id, 30);
    expect(tok3).toBeTruthy();
    await releaseInvoiceReleaseLock(id, tok3!);
  });

  it("verifies Ed25519 Solana wallet ownership challenge and rejects forged signatures", () => {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const ch = createWalletChallenge(wallet, "localhost:3005");

    // Sign with Node Ed25519 PKCS8 private key built from the 32-byte seed
    const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
    const seed = Buffer.from(kp.secretKey.slice(0, 32));
    const privKey = crypto.createPrivateKey({
      key: Buffer.concat([pkcs8Prefix, seed]),
      format: "der",
      type: "pkcs8",
    });
    const sig = crypto.sign(null, Buffer.from(ch.message, "utf8"), privKey);

    const ok = verifyWalletChallengeSignature({
      wallet,
      signatureBase64: sig.toString("base64"),
      challengeToken: ch.challengeToken,
    });
    expect(ok).toEqual({ ok: true, wallet });

    // Tampered signature rejected
    const bad = verifyWalletChallengeSignature({
      wallet,
      signatureBase64: Buffer.alloc(64, 7).toString("base64"),
      challengeToken: ch.challengeToken,
    });
    expect(bad.ok).toBe(false);
  });
});
