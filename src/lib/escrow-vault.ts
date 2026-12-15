import crypto from "crypto";
import bs58 from "bs58";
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
import type { SignedPayoutPayload } from "./payout-service";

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

export type EscrowTxConfirmStatus = "confirmed" | "failed" | "expired" | "outcome_unknown";

export interface ParsedUsdcVerificationResult {
  ok: true;
  payerWallet: string;
  destinationWallet: string;
  mint: string;
  amountBaseUnits: string;
  amountUsdc: number;
}

export interface ParsedUsdcVerificationError {
  ok: false;
  error: string;
}

export interface RpcVerifyConnectionLike {
  getParsedTransaction: (
    signature: string,
    config?: { maxSupportedTransactionVersion?: number; commitment?: "confirmed" | "finalized" }
  ) => Promise<{
    meta: {
      err: unknown;
      preTokenBalances?: Array<{
        accountIndex?: number;
        owner?: string;
        mint: string;
        uiTokenAmount: { amount: string };
      }> | null;
      postTokenBalances?: Array<{
        accountIndex?: number;
        owner?: string;
        mint: string;
        uiTokenAmount: { amount: string };
      }> | null;
      innerInstructions?: Array<{
        instructions: Array<{
          program?: string;
          programId?: { toBase58(): string } | string;
          parsed?: unknown;
          data?: string;
        }>;
      }> | null;
      logMessages?: string[] | null;
    } | null;
    transaction: {
      message: {
        accountKeys: Array<{ pubkey: { toBase58(): string } | string; signer?: boolean }>;
        instructions: Array<{
          program?: string;
          programId?: { toBase58(): string } | string;
          parsed?: unknown;
          data?: string;
        }>;
      };
    };
  } | null>;
}

/**
 * Strictly verifies an on-chain Solana USDC payment by inspecting the confirmed parsed transaction:
 * - Confirms tx landed with meta.err === null
 * - Verifies the actual USDC SPL transfer authority (and source owner) against server-derived authorizedPayers
 * - Confirms the destination wallet's USDC balance increased by >= expectedMinBaseUnits (6 decimals)
 * - Confirms the invoice reference ("LateGuard|<invoiceId>|") is present in the Memo instruction/logs
 */
export async function verifyOnChainUsdcPayment(params: {
  txSig: string;
  invoiceId: string;
  expectedRecipientWallet: string;
  expectedMinBaseUnits: bigint;
  /** Server-derived set of authorized payers (accepted client, funding wallet, or authorized third-party payers). */
  authorizedPayers?: ReadonlySet<string>;
  /** Legacy compatibility: single expected payer wallet if authorizedPayers is not supplied. */
  expectedPayerWallet?: string;
  connection?: RpcVerifyConnectionLike;
}): Promise<ParsedUsdcVerificationResult | ParsedUsdcVerificationError> {
  if (!params.txSig || params.txSig.length < 32) {
    return { ok: false, error: "Invalid Solana transaction signature format." };
  }

  // Enforce server-side payer authorization whenever authorizedPayers is provided
  if (params.authorizedPayers !== undefined && params.authorizedPayers.size === 0) {
    return {
      ok: false,
      error:
        "PAYER_AUTHORIZATION_REQUIRED: No accepted client or authorized payer is bound to this invoice. Client must accept terms or be authorized before payment verification.",
    };
  }

  try {
    const conn: RpcVerifyConnectionLike =
      params.connection ?? (getServerConnection() as unknown as RpcVerifyConnectionLike);
    const tx = await conn.getParsedTransaction(params.txSig, {
      maxSupportedTransactionVersion: 0,
      commitment: "confirmed",
    });
    if (!tx || !tx.meta) {
      return {
        ok: false,
        error: "Confirmed Solana transaction not found yet. Wait a few seconds and retry.",
      };
    }
    if (tx.meta.err) {
      return {
        ok: false,
        error: `Transaction failed on Solana: ${JSON.stringify(tx.meta.err)}`,
      };
    }

    // 1. Identify actual USDC SPL transfer authority & source owner (not just fee payer)
    const keys = tx.transaction.message.accountKeys ?? [];
    const keyStrings = keys.map((k) =>
      typeof k.pubkey === "string" ? k.pubkey : k.pubkey?.toBase58?.() ?? ""
    );
    const firstSigner = keys.find((k) => k.signer) ?? keys[0];
    const feePayerWallet =
      typeof firstSigner?.pubkey === "string"
        ? firstSigner.pubkey
        : firstSigner?.pubkey?.toBase58?.() ?? "";

    const preBalances = tx.meta.preTokenBalances ?? [];
    const postBalances = tx.meta.postTokenBalances ?? [];

    // Build authoritative token-account -> { owner, mint } lookup from pre & post token balances
    const tokenAccountMeta = new Map<string, { owner: string; mint: string }>();
    for (const b of [...preBalances, ...postBalances]) {
      if (typeof b.accountIndex === "number" && keyStrings[b.accountIndex] && b.owner) {
        tokenAccountMeta.set(keyStrings[b.accountIndex], {
          owner: b.owner,
          mint: b.mint,
        });
      }
    }

    const allowedPayers: ReadonlySet<string> | null = params.authorizedPayers
      ? params.authorizedPayers
      : params.expectedPayerWallet
        ? new Set([params.expectedPayerWallet])
        : null;

    // Collect top-level + inner instructions so we bind the exact SPL USDC transfer(s)
    // that credited expectedRecipientWallet directly to an authorized payer's authority & source account.
    const allInstructions = [
      ...(tx.transaction.message.instructions ?? []),
      ...(tx.meta.innerInstructions ?? []).flatMap((group) => group.instructions ?? []),
    ];

    let authorizedToRecipientBaseUnits = BigInt(0);
    let verifiedPayerWallet = "";
    let unauthorizedRecipientTransferAuthority = "";

    for (const ix of allInstructions) {
      const parsed = ix.parsed as
        | {
            type?: string;
            info?: {
              authority?: string;
              multisigAuthority?: string;
              source?: string;
              destination?: string;
              mint?: string;
              amount?: string;
              tokenAmount?: { amount?: string };
            };
          }
        | undefined;
      const pid =
        typeof ix.programId === "string" ? ix.programId : ix.programId?.toBase58?.() ?? "";
      if (
        (ix.program === "spl-token" || pid === TOKEN_PROGRAM_ID.toBase58()) &&
        (parsed?.type === "transfer" || parsed?.type === "transferChecked") &&
        parsed.info
      ) {
        const srcMeta = parsed.info.source ? tokenAccountMeta.get(parsed.info.source) : undefined;
        const dstMeta = parsed.info.destination
          ? tokenAccountMeta.get(parsed.info.destination)
          : undefined;

        const mint = parsed.info.mint || dstMeta?.mint || srcMeta?.mint || "";
        if (mint !== USDC_MINT) continue;

        // Only credit transfers whose destination token account is owned by expectedRecipientWallet
        if (!dstMeta || dstMeta.owner !== params.expectedRecipientWallet) continue;

        const rawAmt = parsed.info.tokenAmount?.amount ?? parsed.info.amount ?? "0";
        let amt = BigInt(0);
        try {
          amt = BigInt(rawAmt);
        } catch {
          amt = BigInt(0);
        }
        if (amt <= BigInt(0)) continue;

        const authority = parsed.info.authority || parsed.info.multisigAuthority || "";
        const sourceOwner = srcMeta?.owner || "";

        const payerIsAuthorized =
          !allowedPayers ||
          (Boolean(authority) &&
            allowedPayers.has(authority) &&
            (!sourceOwner || allowedPayers.has(sourceOwner)));

        if (payerIsAuthorized) {
          authorizedToRecipientBaseUnits += amt;
          if (!verifiedPayerWallet) {
            verifiedPayerWallet = sourceOwner || authority || feePayerWallet;
          }
        } else {
          unauthorizedRecipientTransferAuthority = authority || sourceOwner || feePayerWallet;
        }
      }
    }

    if (authorizedToRecipientBaseUnits < params.expectedMinBaseUnits) {
      if (unauthorizedRecipientTransferAuthority) {
        return {
          ok: false,
          error: `PAYER_NOT_AUTHORIZED: Unauthorized payer (${unauthorizedRecipientTransferAuthority.slice(0, 8)}...) funded the USDC transfer to recipient (${params.expectedRecipientWallet.slice(0, 8)}...).`,
        };
      }
      return {
        ok: false,
        error: `PAYER_TRANSFER_MISMATCH: Authorized payer directly transferred ${(Number(authorizedToRecipientBaseUnits) / 1_000_000).toFixed(2)} USDC to recipient, below required ${(Number(params.expectedMinBaseUnits) / 1_000_000).toFixed(2)} USDC.`,
      };
    }

    const effectivePayer = verifiedPayerWallet || feePayerWallet;
    if (!effectivePayer) {
      return { ok: false, error: "Could not determine transaction payer from on-chain data." };
    }

    // 2. Verify invoice reference in Memo instruction or program logs
    const expectedRef = `LateGuard|${params.invoiceId}|`;
    const memoTexts: string[] = [];
    for (const ix of tx.transaction.message.instructions ?? []) {
      const pid =
        typeof ix.programId === "string" ? ix.programId : ix.programId?.toBase58?.() ?? "";
      if (ix.program === "spl-memo" || pid === SOL_MEMO_PROGRAM_ID) {
        if (typeof ix.parsed === "string") memoTexts.push(ix.parsed);
      }
    }
    for (const log of tx.meta.logMessages ?? []) {
      if (log.includes(expectedRef)) memoTexts.push(log);
    }
    if (!memoTexts.some((m) => m.includes(expectedRef))) {
      return {
        ok: false,
        error: `Transaction is missing the required invoice memo reference (${expectedRef}).`,
      };
    }

    // 3. Verify exact USDC base-unit delta received by expectedRecipientWallet
    const sumForOwner = (
      balances:
        | Array<{ owner?: string; mint: string; uiTokenAmount: { amount: string } }>
        | null
        | undefined
    ): bigint => {
      let total = BigInt(0);
      for (const b of balances ?? []) {
        if (b.mint === USDC_MINT && b.owner === params.expectedRecipientWallet) {
          total += BigInt(b.uiTokenAmount?.amount || "0");
        }
      }
      return total;
    };

    const pre = sumForOwner(preBalances);
    const post = sumForOwner(postBalances);
    const delta = post - pre;

    if (delta <= BigInt(0)) {
      return {
        ok: false,
        error: `Recipient (${params.expectedRecipientWallet.slice(0, 8)}...) received 0 USDC in this transaction.`,
      };
    }
    if (delta < params.expectedMinBaseUnits) {
      const gotUsdc = (Number(delta) / 1e6).toFixed(2);
      const wantUsdc = (Number(params.expectedMinBaseUnits) / 1e6).toFixed(2);
      return {
        ok: false,
        error: `Underpayment detected: received $${gotUsdc} USDC, expected at least $${wantUsdc} USDC.`,
      };
    }

    return {
      ok: true,
      payerWallet: effectivePayer,
      destinationWallet: params.expectedRecipientWallet,
      mint: USDC_MINT,
      amountBaseUnits: delta.toString(),
      amountUsdc: Number((Number(delta) / 1e6).toFixed(6)),
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "Failed to verify Solana transaction on RPC.",
    };
  }
}

export async function broadcastSignedEscrowTx(serializedTx: Uint8Array): Promise<string> {
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    throw new Error("Real Solana transaction broadcast is hard-blocked in test environment.");
  }
  const conn = getServerConnection();
  return conn.sendRawTransaction(serializedTx, { skipPreflight: false });
}

export async function buildSignedLateFeeUsdcTx(params: {
  vault: EncryptedEscrowVault;
  freelancerWallet: string;
  amountBaseUnits: number;
  invoiceId: string;
  daysLate: number;
  delayVisibility: "public" | "private";
}): Promise<SignedPayoutPayload> {
  if (params.amountBaseUnits <= 0) {
    throw new Error("Invalid late fee base-unit amount.");
  }
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const recipient = new PublicKey(params.freelancerWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalancesStrict(escrowKp.publicKey.toBase58(), conn);
  const availableBaseUnits = Math.floor(balances.usdc * 1e6);
  if (availableBaseUnits <= 0) {
    throw new Error("Escrow vault has 0 USDC available for late-fee release.");
  }
  if (balances.sol < 0.0002) {
    throw new Error("Escrow vault needs a tiny SOL gas stipend (~0.002 SOL) to sign the USDC transfer.");
  }

  const sendBaseUnits = Math.min(params.amountBaseUnits, availableBaseUnits);
  const sendUsdc = Number((sendBaseUnits / 1e6).toFixed(6));
  const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
  const destAta = deriveAta(recipient, usdcMint);

  const tx = new Transaction();
  tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, recipient, usdcMint));
  tx.add(buildSplTransferIx(sourceAta, destAta, escrowKp.publicKey, BigInt(sendBaseUnits)));

  if (params.delayVisibility === "public") {
    const memoText = `LateGuard|${params.invoiceId}|LATE_FEE_RELEASED|${params.daysLate}d_late|$${sendUsdc.toFixed(2)}_USDC`;
    tx.add(
      new TransactionInstruction({
        keys: [{ pubkey: escrowKp.publicKey, isSigner: true, isWritable: false }],
        programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
        data: Buffer.from(memoText, "utf8"),
      })
    );
  }

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const serializedTx = tx.serialize();
  const txSig = tx.signature ? bs58.encode(tx.signature) : "";
  return {
    txSig,
    blockhash,
    lastValidBlockHeight,
    serializedTx,
    amountBaseUnits: sendBaseUnits,
    amountUsdc: sendUsdc,
    destinationWallet: params.freelancerWallet,
  };
}

export async function buildSignedSettlementReleaseTx(params: {
  vault: EncryptedEscrowVault;
  freelancerWallet: string;
  invoiceId: string;
}): Promise<SignedPayoutPayload> {
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const freelancerPk = new PublicKey(params.freelancerWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalancesStrict(escrowKp.publicKey.toBase58(), conn);
  const rawBaseUnits = Math.floor(balances.usdc * 1e6);
  if (rawBaseUnits <= 0 || balances.sol < 0.0002) {
    throw new Error("No releasable USDC deposit in Escrow Vault.");
  }

  const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
  const destAta = deriveAta(freelancerPk, usdcMint);

  const tx = new Transaction();
  tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, freelancerPk, usdcMint));
  tx.add(buildSplTransferIx(sourceAta, destAta, escrowKp.publicKey, BigInt(rawBaseUnits)));
  tx.add(
    new TransactionInstruction({
      keys: [{ pubkey: escrowKp.publicKey, isSigner: true, isWritable: false }],
      programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
      data: Buffer.from(`LateGuard|${params.invoiceId}|ESCROW_RELEASED_ON_SETTLEMENT`, "utf8"),
    })
  );

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const serializedTx = tx.serialize();
  const txSig = tx.signature ? bs58.encode(tx.signature) : "";
  return {
    txSig,
    blockhash,
    lastValidBlockHeight,
    serializedTx,
    amountBaseUnits: rawBaseUnits,
    amountUsdc: Number((rawBaseUnits / 1e6).toFixed(6)),
    destinationWallet: params.freelancerWallet,
  };
}

export async function buildSignedRefundTx(params: {
  vault: EncryptedEscrowVault;
  clientWallet: string;
  invoiceId: string;
}): Promise<SignedPayoutPayload> {
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const clientPk = new PublicKey(params.clientWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalancesStrict(escrowKp.publicKey.toBase58(), conn);
  const lamports = await conn.getBalance(escrowKp.publicKey, "confirmed");
  const destAta = deriveAta(clientPk, usdcMint);
  let needsAtaRent = false;
  if (balances.usdc > 0) {
    const ataInfo = await conn.getAccountInfo(destAta, "confirmed");
    needsAtaRent = !ataInfo;
  }
  const ataRentLamports = needsAtaRent ? 2_050_000 : 0;
  const feeBuffer = 25_000 + ataRentLamports;

  if (balances.usdc <= 0 && lamports <= feeBuffer) {
    throw new Error("Escrow vault has no locked funds to refund.");
  }
  if (balances.usdc > 0 && lamports < feeBuffer) {
    throw new Error(
      `Escrow vault SOL (${(lamports / LAMPORTS_PER_SOL).toFixed(5)} SOL) is below required fee${
        needsAtaRent ? " + recipient USDC ATA rent (~0.00208 SOL)" : ""
      }. Top up escrow gas before refunding.`
    );
  }

  const tx = new Transaction();
  const rawBaseUnits = Math.floor(balances.usdc * 1e6);
  if (rawBaseUnits > 0) {
    const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
    if (needsAtaRent) {
      tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, clientPk, usdcMint));
    }
    tx.add(buildSplTransferIx(sourceAta, destAta, escrowKp.publicKey, BigInt(rawBaseUnits)));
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

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const serializedTx = tx.serialize();
  const txSig = tx.signature ? bs58.encode(tx.signature) : "";
  return {
    txSig,
    blockhash,
    lastValidBlockHeight,
    serializedTx,
    amountBaseUnits: rawBaseUnits,
    amountUsdc: Number((rawBaseUnits / 1e6).toFixed(6)),
    amountSol: Number((refundLamports / LAMPORTS_PER_SOL).toFixed(6)),
    destinationWallet: params.clientWallet,
  };
}

export async function confirmSubmittedEscrowTx(params: {
  txSig: string;
  lastValidBlockHeight: number;
  connection?: Pick<Connection, "getSignatureStatuses" | "getBlockHeight">;
  maxPolls?: number;
  pollMs?: number;
}): Promise<{ status: EscrowTxConfirmStatus; error?: string }> {
  const conn = params.connection ?? getServerConnection();
  const maxPolls = params.maxPolls ?? 12;
  const pollMs = params.pollMs ?? 1200;

  for (let i = 0; i < maxPolls; i++) {
    try {
      const res = await conn.getSignatureStatuses([params.txSig], {
        searchTransactionHistory: true,
      });
      const st = res.value[0];
      if (st) {
        if (st.err) {
          return { status: "failed", error: `On-chain failure: ${JSON.stringify(st.err)}` };
        }
        if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
          return { status: "confirmed" };
        }
      }
      const height = await conn.getBlockHeight("confirmed");
      if (height > params.lastValidBlockHeight) {
        return {
          status: "expired",
          error: `Transaction blockhash expired at block height ${height} > ${params.lastValidBlockHeight}.`,
        };
      }
    } catch {
      // Transient RPC timeout — keep polling before declaring outcome_unknown
    }
    if (i < maxPolls - 1) {
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  return {
    status: "outcome_unknown",
    error: `Submitted (${params.txSig.slice(0, 10)}...) but confirmation timed out; reconcile before retrying.`,
  };
}

export async function getEscrowBalancesStrict(
  escrowPubkey: string,
  connection?: Pick<Connection, "getBalance" | "getParsedTokenAccountsByOwner">
): Promise<EscrowBalances> {
  const conn = connection ?? getServerConnection();
  const pk = new PublicKey(escrowPubkey);
  const lamports = await conn.getBalance(pk, "confirmed");
  let usdc = 0;
  const tokenAccts = await conn.getParsedTokenAccountsByOwner(pk, {
    mint: new PublicKey(USDC_MINT),
  });
  for (const acct of tokenAccts.value) {
    const amt = Number(acct.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0);
    usdc += amt;
  }
  return {
    sol: Number((lamports / LAMPORTS_PER_SOL).toFixed(6)),
    usdc: Number(usdc.toFixed(6)),
  };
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
}): Promise<{
  txSig: string;
  blockhash: string;
  lastValidBlockHeight: number;
  status: EscrowTxConfirmStatus;
  error?: string;
  releasedUsdc: number;
  memoAttached: boolean;
}> {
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

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const conf = await confirmSubmittedEscrowTx({ txSig, lastValidBlockHeight, connection: conn });
  return {
    txSig,
    blockhash,
    lastValidBlockHeight,
    status: conf.status,
    error: conf.error,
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
}): Promise<{
  txSig: string;
  blockhash: string;
  lastValidBlockHeight: number;
  status: EscrowTxConfirmStatus;
  error?: string;
  refundedUsdc: number;
  refundedSol: number;
}> {
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const clientPk = new PublicKey(params.clientWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  // Fail closed on RPC outage so we never cancel without refunding
  const balances = await getEscrowBalancesStrict(escrowKp.publicKey.toBase58(), conn);
  const lamports = await conn.getBalance(escrowKp.publicKey, "confirmed");
  const destAta = deriveAta(clientPk, usdcMint);
  let needsAtaRent = false;
  if (balances.usdc > 0) {
    const ataInfo = await conn.getAccountInfo(destAta, "confirmed");
    needsAtaRent = !ataInfo;
  }
  const ataRentLamports = needsAtaRent ? 2_050_000 : 0; // ~0.00205 SOL SPL ATA rent exemption
  const feeBuffer = 25_000 + ataRentLamports;

  if (balances.usdc <= 0 && lamports <= feeBuffer) {
    throw new Error("Escrow vault has no locked funds to refund.");
  }
  if (balances.usdc > 0 && lamports < feeBuffer) {
    throw new Error(
      `Escrow vault SOL (${(lamports / LAMPORTS_PER_SOL).toFixed(5)} SOL) is below required fee${
        needsAtaRent ? " + recipient USDC ATA rent (~0.00208 SOL)" : ""
      }. Top up escrow gas before refunding.`
    );
  }

  const tx = new Transaction();
  let refundedUsdc = 0;

  if (balances.usdc > 0) {
    const rawUsdc = BigInt(Math.floor(balances.usdc * 1e6));
    const sourceAta = deriveAta(escrowKp.publicKey, usdcMint);
    if (needsAtaRent) {
      tx.add(buildCreateAtaIdempotentIx(escrowKp.publicKey, destAta, clientPk, usdcMint));
    }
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

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const conf = await confirmSubmittedEscrowTx({ txSig, lastValidBlockHeight, connection: conn });
  return {
    txSig,
    blockhash,
    lastValidBlockHeight,
    status: conf.status,
    error: conf.error,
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
}): Promise<{
  txSig: string;
  blockhash: string;
  lastValidBlockHeight: number;
  status: EscrowTxConfirmStatus;
  error?: string;
  releasedUsdc: number;
}> {
  const conn = getServerConnection();
  const escrowKp = decryptEscrowKeypair(params.vault);
  const freelancerPk = new PublicKey(params.freelancerWallet);
  const usdcMint = new PublicKey(USDC_MINT);

  const balances = await getEscrowBalancesStrict(escrowKp.publicKey.toBase58(), conn);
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

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = escrowKp.publicKey;
  tx.sign(escrowKp);

  const txSig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const conf = await confirmSubmittedEscrowTx({ txSig, lastValidBlockHeight, connection: conn });
  return {
    txSig,
    blockhash,
    lastValidBlockHeight,
    status: conf.status,
    error: conf.error,
    releasedUsdc: Number((Number(rawUsdc) / 1e6).toFixed(4)),
  };
}
