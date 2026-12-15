import { NextRequest, NextResponse } from "next/server";
import {
  Connection,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { SOL_MEMO_PROGRAM_ID, USDC_MINT } from "@/lib/catalog";
import { fetchFiatAndTokenPrices } from "@/lib/coingecko";
import { computeInvoiceValuation } from "@/lib/late-fee";
import {
  getConfirmedLedgerBaseUnits,
  isDisputePauseActive,
  loadInvoiceFromCloud,
  resolveAuthorizedPayers,
} from "@/lib/store";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const ACTION_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept-Encoding",
  "X-Action-Version": "2.1.3",
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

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
    data: Buffer.from([1]),
  });
}

function buildSplTransferIx(
  sourceAta: PublicKey,
  destAta: PublicKey,
  owner: PublicKey,
  rawAmount: bigint
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 3;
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

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: ACTION_HEADERS });
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) {
    return NextResponse.json(
      { error: "Invoice not found" },
      { status: 404, headers: ACTION_HEADERS }
    );
  }

  let prices;
  try {
    prices = await fetchFiatAndTokenPrices(inv.freelancerCurrency);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch CoinGecko pricing." },
      { status: 502, headers: ACTION_HEADERS }
    );
  }

  const { confirmedDepositBaseUnits, confirmedLateFeePaidBaseUnits } =
    getConfirmedLedgerBaseUnits(inv);

  const val = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    confirmedDepositBaseUnits: inv.depositLocked ? confirmedDepositBaseUnits : 0,
    confirmedLateFeePaidBaseUnits,
    status: inv.status,
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
  });

  const disputeActive = isDisputePauseActive(inv);
  const statusText =
    inv.status === "settled"
      ? "Already Settled on Solana"
      : inv.status === "settlement_pending_escrow"
        ? "Client Paid — Escrow Release Pending Reconciliation"
        : inv.status === "cancelled"
          ? "Cancelled & Escrow Refunded"
          : disputeActive
            ? "Dispute Pause Active (72h Review Window)"
            : val.isOverdue
              ? `OVERDUE (${val.daysLate}d late • +${val.appliedLateFeePct}% late fee active)`
              : `Due in ${val.daysUntilDue}d (Pay on time for Fast Payer Memo badge)`;

  return NextResponse.json(
    {
      type: "action",
      icon: "https://coin-images.coingecko.com/coins/images/6319/small/usdc.png",
      title: `LateGuard Invoice ${inv.id} — $${val.netDueUsd.toFixed(2)} USDC`,
      description: `${inv.deliverable} for ${inv.clientName}. ${statusText}. Priced live via CoinGecko API.`,
      label: `Pay $${val.netDueUsd.toFixed(2)} USDC`,
      disabled: inv.status !== "pending",
      links: {
        actions: [
          {
            label: `Settle Full Balance ($${val.netDueUsd.toFixed(2)} USDC)`,
            href: `/api/actions/pay/${inv.id}?mode=full`,
          },
          ...(!inv.depositLocked && inv.goodFaithDepositPct > 0
            ? [
                {
                  label: `Lock ${inv.goodFaithDepositPct}% Good-Faith Deposit ($${(
                    (inv.principalUsd * inv.goodFaithDepositPct) /
                    100
                  ).toFixed(2)} USDC + 0.002 SOL gas)`,
                  href: `/api/actions/pay/${inv.id}?mode=deposit`,
                },
              ]
            : []),
        ],
      },
    },
    { headers: ACTION_HEADERS }
  );
}

/**
 * Solana Actions v2.1.3 POST handler: builds a real unsigned USDC transfer + LateGuard invoice Memo
 * transaction for either full settlement (?mode=full) or USDC good-faith deposit (?mode=deposit).
 */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const inv = await loadInvoiceFromCloud(id);
  if (!inv || inv.status !== "pending") {
    return NextResponse.json(
      { error: "Pending invoice not found." },
      { status: 404, headers: ACTION_HEADERS }
    );
  }

  let accountStr = "";
  try {
    const body = (await req.json()) as { account?: string };
    accountStr = body.account?.trim() ?? "";
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body. Expected { account: '<solana-pubkey>' }." },
      { status: 400, headers: ACTION_HEADERS }
    );
  }

  let payerPk: PublicKey;
  try {
    payerPk = new PublicKey(accountStr);
  } catch {
    return NextResponse.json(
      { error: "Invalid Solana account public key." },
      { status: 400, headers: ACTION_HEADERS }
    );
  }

  // Enforce server-side payer authorization on Blink payment path as well
  const authorizedPayers = resolveAuthorizedPayers(inv);
  if (authorizedPayers.size === 0) {
    return NextResponse.json(
      {
        error:
          "PAYER_AUTHORIZATION_REQUIRED: Client must accept invoice terms (or authorize a payer) before paying via Blink.",
      },
      { status: 403, headers: ACTION_HEADERS }
    );
  }
  if (!authorizedPayers.has(payerPk.toBase58())) {
    return NextResponse.json(
      {
        error: `PAYER_NOT_AUTHORIZED: Wallet ${payerPk.toBase58().slice(0, 8)}... is not an accepted client or authorized third-party payer for ${inv.id}.`,
      },
      { status: 403, headers: ACTION_HEADERS }
    );
  }

  const mode = req.nextUrl.searchParams.get("mode") === "deposit" ? "deposit" : "full";
  const { confirmedDepositBaseUnits, confirmedLateFeePaidBaseUnits } =
    getConfirmedLedgerBaseUnits(inv);

  const val = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    confirmedDepositBaseUnits: inv.depositLocked ? confirmedDepositBaseUnits : 0,
    confirmedLateFeePaidBaseUnits,
    status: inv.status,
    liveFxRate: 1,
  });

  const usdcMint = new PublicKey(USDC_MINT);
  const sourceAta = deriveAta(payerPk, usdcMint);
  const tx = new Transaction();
  let message = "";

  if (mode === "deposit") {
    const depositBaseUnits = Math.round((val.principalBaseUnits * inv.goodFaithDepositPct) / 100);
    if (depositBaseUnits <= 0) {
      return NextResponse.json(
        { error: "This invoice has no good-faith deposit configured." },
        { status: 400, headers: ACTION_HEADERS }
      );
    }
    const depositUsd = Number((depositBaseUnits / 1e6).toFixed(2));
    const escrowPk = new PublicKey(inv.escrowVault.publicKey);
    const destAta = deriveAta(escrowPk, usdcMint);
    tx.add(buildCreateAtaIdempotentIx(payerPk, destAta, escrowPk, usdcMint));
    tx.add(buildSplTransferIx(sourceAta, destAta, payerPk, BigInt(depositBaseUnits)));
    tx.add(
      SystemProgram.transfer({
        fromPubkey: payerPk,
        toPubkey: escrowPk,
        lamports: Math.round(0.002 * LAMPORTS_PER_SOL),
      })
    );
    tx.add(
      new TransactionInstruction({
        keys: [{ pubkey: payerPk, isSigner: true, isWritable: false }],
        programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
        data: Buffer.from(`LateGuard|${inv.id}|USDC_ESCROW|$${depositUsd.toFixed(2)}_USDC`, "utf8"),
      })
    );
    message = `Lock $${depositUsd.toFixed(2)} USDC (+0.002 SOL gas) into LateGuard Escrow for ${inv.id}`;
  } else {
    const freelancerPk = new PublicKey(inv.freelancerWallet);
    const destAta = deriveAta(freelancerPk, usdcMint);
    const rawUsdc = BigInt(Math.max(1, val.netDueBaseUnits));
    const memoText = `LateGuard|${inv.id}|${
      val.daysLate === 0 ? "FAST_PAYER" : `LATE_${val.daysLate}D`
    }|$${val.netDueUsd.toFixed(2)}_USDC`;
    tx.add(buildCreateAtaIdempotentIx(payerPk, destAta, freelancerPk, usdcMint));
    tx.add(buildSplTransferIx(sourceAta, destAta, payerPk, rawUsdc));
    tx.add(
      new TransactionInstruction({
        keys: [{ pubkey: payerPk, isSigner: true, isWritable: false }],
        programId: new PublicKey(SOL_MEMO_PROGRAM_ID),
        data: Buffer.from(memoText, "utf8"),
      })
    );
    message = `Settle $${val.netDueUsd.toFixed(2)} USDC for LateGuard Invoice ${inv.id}`;
  }

  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || "https://solana-rpc.publicnode.com";
  const conn = new Connection(rpcUrl, "confirmed");
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = payerPk;

  const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return NextResponse.json(
    {
      transaction: Buffer.from(serialized).toString("base64"),
      message,
    },
    { headers: ACTION_HEADERS }
  );
}
