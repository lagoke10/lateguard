import crypto from "crypto";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { SOL_MEMO_PROGRAM_ID, USDC_MINT } from "./catalog";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export interface EncryptedEscrowVault {
  publicKey: string;
  encryptedSecretBase64: string;
  ivHex: string;
  authTagHex: string;
  createdAtIso: string;
}

export interface EscrowBalances {
  sol: number;
  usdc: number;
}

function deriveAta(owner: PublicKey, mint: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

function buildCreateAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent
  });
}

function buildSplTransferIx(
  sourceAta: PublicKey,
  destAta: PublicKey,
  owner: PublicKey,
  rawAmount: bigint
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 3; // Transfer
  data.writeBigUInt64LE(rawAmount, 1);
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

function getEncryptionKey(): Buffer {
  const secret =
    process.env.LATEGUARD_ESCROW_SECRET?.trim() ||
    process.env.VEIL_VAULT_SECRET?.trim() ||
    "";
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "LATEGUARD_ESCROW_SECRET is required in production for Escrow Vault operations."
      );
    }
    return crypto
      .createHash("sha256")
      .update("lateguard-dev-escrow-key-change-in-production")
      .digest();
  }
  return crypto.createHash("sha256").update(secret).digest();
}

export function createEncryptedEscrowVault(): EncryptedEscrowVault {
  const kp = Keypair.generate();
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(kp.secretKey)), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    publicKey: kp.publicKey.toBase58(),
    encryptedSecretBase64: encrypted.toString("base64"),
    ivHex: iv.toString("hex"),
    authTagHex: authTag.toString("hex"),
    createdAtIso: new Date().toISOString(),
  };
}

export function decryptEscrowKeypair(vault: EncryptedEscrowVault): Keypair {
  const key = getEncryptionKey();
  const iv = Buffer.from(vault.ivHex, "hex");
  const authTag = Buffer.from(vault.authTagHex, "hex");
  const encrypted = Buffer.from(vault.encryptedSecretBase64, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return Keypair.fromSecretKey(new Uint8Array(decrypted));
}

function getServerConnection(): Connection {
  const rpcUrl =
    process.env.SOLANA_RPC_URL?.trim() || "https://solana-rpc.publicnode.com";
  return new Connection(rpcUrl, "confirmed");
}

export async function verifyConfirmedSolanaTx(
  txSig: string
): Promise<{ confirmed: boolean; err?: string }> {
  if (!txSig || txSig.length < 32) {
    return { confirmed: false, err: "Invalid Solana transaction signature format." };
  }
  try {
    const conn = getServerConnection();
    const res = await conn.getSignatureStatuses([txSig], { searchTransactionHistory: true });
    const status = res.value[0];
    if (!status) {
      return {
        confirmed: false,
        err: "Transaction not found on Solana yet. Wait a few seconds and retry.",
      };
    }
    if (status.err) {
      return {
        confirmed: false,
        err: `Transaction failed on Solana: ${JSON.stringify(status.err)}`,
      };
    }
    if (
      status.confirmationStatus === "confirmed" ||
      status.confirmationStatus === "finalized"
    ) {
      return { confirmed: true };
    }
    return {
      confirmed: false,
      err: `Transaction status is ${status.confirmationStatus ?? "pending"} (not yet confirmed).`,
    };
  } catch (err) {
    return {
      confirmed: false,
      err: err instanceof Error ? err.message : "Failed to query Solana RPC for transaction status.",
    };
  }
}

export async function getEscrowBalances(escrowPubkey: string): Promise<EscrowBalances> {
  try {
    const conn = getServerConnection();
    const pk = new PublicKey(escrowPubkey);
    const lamports = await conn.getBalance(pk, "confirmed");
    let usdc = 0;
    try {
      const tokenAccts = await conn.getParsedTokenAccountsByOwner(pk, {
        mint: new PublicKey(USDC_MINT),
      });
      for (const acct of tokenAccts.value) {
        const amt = Number(acct.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0);
        usdc += amt;
      }
    } catch {
      // No USDC ATA yet
    }
    return {
      sol: Number((lamports / LAMPORTS_PER_SOL).toFixed(6)),
      usdc: Number(usdc.toFixed(4)),
    };
  } catch {
    return { sol: 0, usdc: 0 };
  }
}

/**
 * Releases the pre-agreed late fee in USDC (zero volatility mismatch!) from the Escrow Vault
 * directly to the freelancer's Solana wallet, optionally attaching a Public Solana Memo.
 */
export async function releaseEscrowLateFeeUsdc(params: {
  vault: EncryptedEscrowVault;
  freelancerWallet: string;
  lateFeeUsd: number;
  invoiceId: string;
  daysLate: number;
  delayVisibility: "public" | "private";
}): Promise<{ txSig: string; releasedUsdc: number; memoAttached: boolean }> {
  if (params.lateFeeUsd <= 0) {
    throw new Error("Invalid late fee amount.");
  }

  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const recipient = new PublicKey(params.freelancerWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalances(escrowKp.publicKey.toBase58());
  if (balances.usdc <= 0) {
    throw new Error("Escrow vault has 0 USDC available for late-fee release.");
  }
  if (balances.sol < 0.0002) {
    throw new Error("Escrow vault needs a tiny SOL gas stipend (~0.002 SOL) to sign the USDC transfer.");
  }

  const sendUsdc = Math.min(params.lateFeeUsd, balances.usdc);
  const rawUsdc = BigInt(Math.max(1, Math.floor(sendUsdc * 1e6)));
  const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
  const destAta = deriveAta(recipient, usdcMint);

  const tx = new Transaction();
  tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, recipient, usdcMint));
  tx.add(buildSplTransferIx(sourceAta, destAta, escrowKp.publicKey, rawUsdc));

  let memoAttached = false;
  if (params.delayVisibility === "public") {
    const memoText = `LateGuard|${params.invoiceId}|LATE_FEE_RELEASED|${params.daysLate}d_late|$${sendUsdc.toFixed(2)}_USDC`;
    tx.add(
      new TransactionInstruction({
        keys: [{ pubkey: escrowKp.publicKey, isSigner: true, isWritable: false }],
        programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
        data: Buffer.from(memoText, "utf8"),
      })
    );
    memoAttached = true;
  }

  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  return {
    txSig,
    releasedUsdc: Number((Number(rawUsdc) / 1e6).toFixed(4)),
    memoAttached,
  };
}

/**
 * Fallback SOL release if a legacy/SOL deposit was locked in the Escrow Vault.
 */
export async function releaseEscrowLateFeeSol(params: {
  vault: EncryptedEscrowVault;
  freelancerWallet: string;
  lateFeeUsd: number;
  solPriceUsd: number;
  invoiceId: string;
  daysLate: number;
  delayVisibility: "public" | "private";
}): Promise<{ txSig: string; releasedSol: number; memoAttached: boolean }> {
  if (params.lateFeeUsd <= 0 || params.solPriceUsd <= 0) {
    throw new Error("Invalid late fee or live SOL price.");
  }

  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const recipient = new PublicKey(params.freelancerWallet);
  const balanceLamports = await conn.getBalance(escrowKp.publicKey, "confirmed");

  const feeBufferLamports = 15_000;
  const targetSol = params.lateFeeUsd / params.solPriceUsd;
  const targetLamports = Math.floor(targetSol * LAMPORTS_PER_SOL);
  const sendLamports = Math.min(targetLamports, Math.max(0, balanceLamports - feeBufferLamports));

  if (sendLamports <= 0) {
    throw new Error(
      `Escrow vault (${params.vault.publicKey.slice(0, 8)}...) has 0 releasable SOL. Lock a Good-Faith Deposit first.`
    );
  }

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: escrowKp.publicKey,
      toPubkey: recipient,
      lamports: sendLamports,
    })
  );

  let memoAttached = false;
  if (params.delayVisibility === "public") {
    const memoText = `LateGuard|${params.invoiceId}|LATE_FEE_RELEASED|${params.daysLate}d_late|$${params.lateFeeUsd.toFixed(2)}_USD`;
    tx.add(
      new TransactionInstruction({
        keys: [{ pubkey: escrowKp.publicKey, isSigner: true, isWritable: false }],
        programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
        data: Buffer.from(memoText, "utf8"),
      })
    );
    memoAttached = true;
  }

  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  return {
    txSig,
    releasedSol: Number((sendLamports / LAMPORTS_PER_SOL).toFixed(6)),
    memoAttached,
  };
}

/**
 * Two-sided protection: Refunds 100% of locked USDC (and any remaining SOL above tx fee)
 * from the Escrow Vault directly back to the client's Solana wallet if the invoice is cancelled.
 */
export async function refundEscrowToClient(params: {
  vault: EncryptedEscrowVault;
  clientWallet: string;
  invoiceId: string;
}): Promise<{ txSig: string; refundedUsdc: number; refundedSol: number }> {
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const clientPk = new PublicKey(params.clientWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalances(escrowKp.publicKey.toBase58());
  const lamports = await conn.getBalance(escrowKp.publicKey, "confirmed");
  const feeBuffer = 20_000;

  if (balances.usdc <= 0 && lamports <= feeBuffer) {
    throw new Error("Escrow vault has no locked funds to refund.");
  }

  const tx = new Transaction();
  let refundedUsdc = 0;

  if (balances.usdc > 0) {
    const rawUsdc = BigInt(Math.floor(balances.usdc * 1e6));
    const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
    const destAta = deriveAta(clientPk, usdcMint);
    tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, clientPk, usdcMint));
    tx.add(buildSplTransferIx(sourceAta, destAta, escrowKp.publicKey, rawUsdc));
    refundedUsdc = Number((Number(rawUsdc) / 1e6).toFixed(4));
  }

  const refundLamports = Math.max(0, lamports - feeBuffer);
  if (refundLamports > 5000) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: escrowKp.publicKey,
        toPubkey: clientPk,
        lamports: refundLamports,
      })
    );
  }

  tx.add(
    new TransactionInstruction({
      keys: [{ pubkey: escrowKp.publicKey, isSigner: true, isWritable: false }],
      programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
      data: Buffer.from(`LateGuard|${params.invoiceId}|ESCROW_REFUNDED`, "utf8"),
    })
  );

  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  return {
    txSig,
    refundedUsdc,
    refundedSol: Number((refundLamports / LAMPORTS_PER_SOL).toFixed(6)),
  };
}

/**
 * Releases 100% of the locked USDC Good-Faith Deposit from the Escrow Vault directly
 * to the freelancer's Solana wallet when the client settles the remaining net balance,
 * ensuring the freelancer receives Principal = Client Payment + Locked Escrow Deposit.
 */
export async function releaseEscrowDepositOnSettlement(params: {
  vault: EncryptedEscrowVault;
  freelancerWallet: string;
  invoiceId: string;
}): Promise<{ txSig: string; releasedUsdc: number }> {
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const freelancerPk = new PublicKey(params.freelancerWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalances(escrowKp.publicKey.toBase58());
  if (balances.usdc <= 0 || balances.sol < 0.0002) {
    throw new Error("No releasable USDC deposit in Escrow Vault.");
  }

  const rawUsdc = BigInt(Math.floor(balances.usdc * 1e6));
  const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
  const destAta = deriveAta(freelancerPk, usdcMint);

  const tx = new Transaction();
  tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, freelancerPk, usdcMint));
  tx.add(buildSplTransferIx(sourceAta, destAta, escrowKp.publicKey, rawUsdc));
  tx.add(
    new TransactionInstruction({
      keys: [{ pubkey: escrowKp.publicKey, isSigner: true, isWritable: false }],
      programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
      data: Buffer.from(`LateGuard|${params.invoiceId}|ESCROW_RELEASED_ON_SETTLEMENT`, "utf8"),
    })
  );

  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  return {
    txSig,
    releasedUsdc: Number((Number(rawUsdc) / 1e6).toFixed(4)),
  };
}
