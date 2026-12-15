import crypto from "crypto";
import fs from "fs";
import path from "path";
import { type LateFeeTier } from "./late-fee";
import { createEncryptedEscrowVault, type EncryptedEscrowVault } from "./escrow-vault";

export interface PayoutAttempt {
  id: string;
  /** Stable idempotency key for a specific obligation (e.g. latefee:INV:tier5, settle-escrow:INV, cancel-refund:INV) */
  operationId: string;
  kind: "late_fee_release" | "settlement_escrow_release" | "cancel_refund";
  status: "pending_submit" | "submitted" | "confirmed" | "failed" | "expired" | "outcome_unknown";
  txSig?: string;
  blockhash?: string;
  lastValidBlockHeight?: number;
  amountBaseUnits: string;
  amountUsdc: number;
  amountSol?: number;
  destinationWallet: string;
  appliedToLedger: boolean;
  createdAtIso: string;
  updatedAtIso: string;
  error?: string;
}

export interface VerifiedPaymentReceipt {
  txSig: string;
  kind: "deposit" | "settlement";
  payerWallet: string;
  destinationWallet: string;
  mint: string;
  amountBaseUnits: string;
  amountUsdc: number;
  verifiedAtIso: string;
}

export interface DelayRecord {
  recordedAtIso: string;
  daysLate: number;
  lateFeeUsd: number;
  visibility: "public" | "private";
  releasedUsdc?: number;
  releasedSol?: number;
  releaseTxSig?: string;
  note: string;
}

export interface DisputeEvent {
  openedAtIso: string;
  expiresAtIso: string;
  liftedAtIso?: string;
  reason: string;
  openedByWallet?: string;
}

export interface StoredInvoice {
  id: string;
  freelancerName: string;
  freelancerWallet: string;
  clientName: string;
  clientEmail?: string;
  clientWallet?: string;
  deliverable: string;
  principalUsd: number;
  freelancerCurrency: string;
  dueDateIso: string;
  createdAtIso: string;
  tiers: LateFeeTier[];
  goodFaithDepositPct: number;
  delayVisibility: "public" | "private";
  escrowVault: EncryptedEscrowVault;
  depositLocked: boolean;
  depositAsset?: "SOL" | "USDC";
  depositAmountUi?: number;
  verifiedDepositUsdc?: number;
  verifiedFundingWallet?: string;
  depositTxSig?: string;
  depositReceipt?: VerifiedPaymentReceipt;
  clientAcceptedAtIso?: string;
  clientAcceptedWallet?: string;
  /** Explicitly authorized third-party payer wallets stored server-side (managed by freelancer or accepted client) */
  authorizedThirdPartyPayers?: string[];
  workDelivered: boolean;
  deliveredAtIso?: string;
  deliveryNote?: string;
  disputed: boolean;
  disputeReason?: string;
  disputedAtIso?: string;
  disputeExpiresAtIso?: string;
  disputeUsed?: boolean;
  disputeHistory?: DisputeEvent[];
  lateFeeReleased: boolean;
  lateFeeReleasedUsd?: number;
  lateFeeReleaseTxSig?: string;
  lateFeeReleasedUsdc?: number;
  lateFeeReleasedSol?: number;
  payoutLedger?: PayoutAttempt[];
  delayRecord?: DelayRecord;
  status: "pending" | "refund_pending" | "settlement_pending_escrow" | "settled" | "cancelled";
  cancelledAtIso?: string;
  refundTxSig?: string;
  settledAtIso?: string;
  settledTokenSymbol?: string;
  settledAmountUsd?: number;
  settledTxSig?: string;
  settlementReceipt?: VerifiedPaymentReceipt;
  escrowSettlementTxSig?: string;
  memoAttestation?: string;
}

export function getConfirmedLedgerBaseUnits(inv: Pick<
  StoredInvoice,
  "depositReceipt" | "verifiedDepositUsdc" | "payoutLedger" | "lateFeeReleasedUsd"
>): { confirmedDepositBaseUnits: number; confirmedLateFeePaidBaseUnits: number } {
  const confirmedDepositBaseUnits = inv.depositReceipt?.amountBaseUnits
    ? Math.max(0, Number(inv.depositReceipt.amountBaseUnits))
    : typeof inv.verifiedDepositUsdc === "number" && Number.isFinite(inv.verifiedDepositUsdc)
      ? Math.max(0, Math.round(inv.verifiedDepositUsdc * 1_000_000))
      : 0;

  const confirmedPayoutEntries = (inv.payoutLedger ?? []).filter(
    (p) => p.kind === "late_fee_release" && p.status === "confirmed"
  );
  const confirmedLateFeePaidBaseUnits =
    confirmedPayoutEntries.length > 0
      ? confirmedPayoutEntries.reduce(
          (sum, p) =>
            sum +
            (p.amountBaseUnits
              ? Math.max(0, Number(p.amountBaseUnits))
              : Math.round(p.amountUsdc * 1_000_000)),
          0
        )
      : typeof inv.lateFeeReleasedUsd === "number" && Number.isFinite(inv.lateFeeReleasedUsd)
        ? Math.max(0, Math.round(inv.lateFeeReleasedUsd * 1_000_000))
        : 0;

  return { confirmedDepositBaseUnits, confirmedLateFeePaidBaseUnits };
}

/**
 * Resolves the server-authoritative set of wallets permitted to fund or settle this invoice:
 * - clientAcceptedWallet (client who cryptographically accepted terms)
 * - verifiedFundingWallet (verified on-chain payer who funded escrow)
 * - authorizedThirdPartyPayers (explicitly authorized third-party payers stored server-side)
 */
export function resolveAuthorizedPayers(
  inv: Pick<
    StoredInvoice,
    "clientAcceptedWallet" | "verifiedFundingWallet" | "authorizedThirdPartyPayers"
  >
): Set<string> {
  const allowed = new Set<string>();
  if (inv.clientAcceptedWallet) allowed.add(inv.clientAcceptedWallet);
  if (inv.verifiedFundingWallet) allowed.add(inv.verifiedFundingWallet);
  for (const p of inv.authorizedThirdPartyPayers ?? []) {
    if (p && p.trim()) allowed.add(p.trim());
  }
  return allowed;
}

export const DISPUTE_WINDOW_HOURS = 72;
export const POST_DELIVERY_DISPUTE_GRACE_HOURS = 48;

export function isDisputePauseActive(
  inv: Pick<StoredInvoice, "disputed" | "disputeExpiresAtIso">,
  nowMs = Date.now()
): boolean {
  if (!inv.disputed) return false;
  if (!inv.disputeExpiresAtIso) return true;
  return nowMs < Date.parse(inv.disputeExpiresAtIso);
}

export function canOpenDisputePause(
  inv: Pick<
    StoredInvoice,
    "status" | "freelancerWallet" | "clientWallet" | "disputeUsed" | "dueDateIso" | "deliveredAtIso"
  >,
  callerWallet: string,
  reason?: string,
  nowMs = Date.now()
): { ok: true } | { ok: false; error: string } {
  if (inv.status !== "pending") {
    return { ok: false, error: "Only pending invoices can be paused." };
  }
  if (callerWallet === inv.freelancerWallet) {
    return { ok: false, error: "Freelancer wallet cannot open a client dispute pause." };
  }
  if (inv.clientWallet && callerWallet !== inv.clientWallet) {
    return { ok: false, error: "Only the recorded client wallet can open a dispute pause." };
  }
  if (inv.disputeUsed) {
    return {
      ok: false,
      error: `The one-time ${DISPUTE_WINDOW_HOURS}h Dispute Pause has already been used for this invoice.`,
    };
  }
  if (!reason || reason.trim().length < 10) {
    return {
      ok: false,
      error: "Provide a specific dispute reason (at least 10 characters) for the ProofPay log.",
    };
  }
  const dueMs = Date.parse(inv.dueDateIso);
  const deliveredMs = inv.deliveredAtIso ? Date.parse(inv.deliveredAtIso) : null;
  const withinPostDeliveryWindow =
    deliveredMs !== null &&
    nowMs <= deliveredMs + POST_DELIVERY_DISPUTE_GRACE_HOURS * 60 * 60 * 1000;

  if (nowMs > dueMs && !withinPostDeliveryWindow) {
    return {
      ok: false,
      error:
        "Dispute Pause cannot be opened retroactively after the due date has passed (unless within 48h of deliverable submission).",
    };
  }
  return { ok: true };
}

export interface PublicInvoice extends Omit<StoredInvoice, "escrowVault" | "clientEmail"> {
  escrowPublicKey: string;
  clientEmail?: string;
}

export interface PublicLedgerSummary {
  id: string;
  freelancerName: string;
  freelancerWallet: string;
  clientName: string;
  principalUsd: number;
  freelancerCurrency: string;
  dueDateIso: string;
  createdAtIso: string;
  goodFaithDepositPct: number;
  depositLocked: boolean;
  verifiedDepositUsdc?: number;
  workDelivered: boolean;
  disputeActive: boolean;
  delayVisibility: "public" | "private";
  status: StoredInvoice["status"];
  settledAtIso?: string;
  settledTxSig?: string;
  lateFeeReleasedUsd?: number;
  escrowPublicKey: string;
}

export function toPublicInvoice(
  inv: StoredInvoice,
  opts?: { includePrivateFields?: boolean }
): PublicInvoice {
  const { escrowVault, clientEmail, ...rest } = inv;
  const includePrivate = Boolean(opts?.includePrivateFields);
  return {
    ...rest,
    ...(includePrivate && clientEmail ? { clientEmail } : {}),
    ...(includePrivate || inv.delayVisibility === "public" ? {} : { delayRecord: undefined }),
    escrowPublicKey: escrowVault.publicKey,
  };
}

export function toPublicLedgerSummary(
  inv: StoredInvoice,
  nowMs = Date.now()
): PublicLedgerSummary {
  return {
    id: inv.id,
    freelancerName: inv.freelancerName,
    freelancerWallet: inv.freelancerWallet,
    clientName: inv.clientName,
    principalUsd: inv.principalUsd,
    freelancerCurrency: inv.freelancerCurrency,
    dueDateIso: inv.dueDateIso,
    createdAtIso: inv.createdAtIso,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    verifiedDepositUsdc: inv.verifiedDepositUsdc,
    workDelivered: inv.workDelivered,
    disputeActive: isDisputePauseActive(inv, nowMs),
    delayVisibility: inv.delayVisibility,
    status: inv.status,
    settledAtIso: inv.settledAtIso,
    settledTxSig: inv.settledTxSig,
    lateFeeReleasedUsd: inv.lateFeeReleasedUsd,
    escrowPublicKey: inv.escrowVault.publicKey,
  };
}

const DATA_DIR = path.join(process.cwd(), ".lateguard-data");
const DATA_FILE = path.join(DATA_DIR, "invoices.json");
const REDIS_HASH_KEY = "lateguard:invoices:v1";

function getRedisConfig(): { url: string; token: string } | null {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const token = (
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    ""
  ).trim();
  if (!url || !token) return null;
  return { url, token };
}

async function redisCommand(args: unknown[]): Promise<unknown> {
  const redis = getRedisConfig();
  if (!redis) return null;
  try {
    const res = await fetch(redis.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redis.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      cache: "no-store",
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: unknown };
    return json.result ?? null;
  } catch {
    return null;
  }
}

const g = globalThis as unknown as {
  __lateguardStore?: Map<string, StoredInvoice>;
  __lateguardLoaded?: boolean;
  __lateguardLocks?: Map<string, { token: string; expiresAt: number }>;
  __lateguardReceipts?: Map<string, string>;
};

const REDIS_RECEIPTS_KEY = "lateguard:verified_receipts:v1";

export async function claimVerifiedReceiptSig(
  txSig: string,
  invoiceId: string
): Promise<{ claimed: true } | { claimed: false; existingInvoiceId: string }> {
  const redis = getRedisConfig();
  if (redis) {
    const added = await redisCommand(["HSETNX", REDIS_RECEIPTS_KEY, txSig, invoiceId]);
    if (added === 1 || added === "1") {
      return { claimed: true };
    }
    const existing = await redisCommand(["HGET", REDIS_RECEIPTS_KEY, txSig]);
    return {
      claimed: false,
      existingInvoiceId: typeof existing === "string" ? existing : "unknown",
    };
  }
  if (!g.__lateguardReceipts) g.__lateguardReceipts = new Map();
  const existing = g.__lateguardReceipts.get(txSig);
  if (existing) {
    return { claimed: false, existingInvoiceId: existing };
  }
  g.__lateguardReceipts.set(txSig, invoiceId);
  return { claimed: true };
}

export async function recordPayoutAttempt(
  invoiceId: string,
  attempt: PayoutAttempt
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(invoiceId);
  if (!inv) return undefined;
  const list = inv.payoutLedger ?? [];
  const idx = list.findIndex((p) => p.id === attempt.id);
  if (idx >= 0) {
    list[idx] = attempt;
  } else {
    list.push(attempt);
  }
  inv.payoutLedger = list;
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function addAuthorizedThirdPartyPayer(
  invoiceId: string,
  payerWallet: string
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(invoiceId);
  if (!inv || inv.status !== "pending") return undefined;
  const set = new Set(inv.authorizedThirdPartyPayers ?? []);
  set.add(payerWallet);
  inv.authorizedThirdPartyPayers = Array.from(set);
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function recordClientAcceptance(
  invoiceId: string,
  clientWallet: string
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(invoiceId);
  if (!inv || inv.status !== "pending") return undefined;
  inv.clientAcceptedAtIso = new Date().toISOString();
  inv.clientAcceptedWallet = clientWallet;
  // Never overwrite an already-bound verifiedFundingWallet
  if (!inv.verifiedFundingWallet && !inv.clientWallet) {
    inv.clientWallet = clientWallet;
  }
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function acquireInvoiceReleaseLock(
  invoiceId: string,
  ttlSeconds = 45
): Promise<string | null> {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  const lockKey = `lateguard:lock:release:${invoiceId}`;
  const redis = getRedisConfig();
  if (redis) {
    const res = await redisCommand(["SET", lockKey, token, "NX", "EX", String(ttlSeconds)]);
    return res === "OK" ? token : null;
  }
  if (!g.__lateguardLocks) g.__lateguardLocks = new Map();
  const existing = g.__lateguardLocks.get(lockKey);
  if (existing && existing.expiresAt > Date.now()) return null;
  g.__lateguardLocks.set(lockKey, { token, expiresAt: Date.now() + ttlSeconds * 1000 });
  return token;
}

export async function releaseInvoiceReleaseLock(invoiceId: string, token: string): Promise<void> {
  const lockKey = `lateguard:lock:release:${invoiceId}`;
  const redis = getRedisConfig();
  if (redis) {
    const lua =
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
    await redisCommand(["EVAL", lua, "1", lockKey, token]);
    return;
  }
  const existing = g.__lateguardLocks?.get(lockKey);
  if (existing && existing.token === token) {
    g.__lateguardLocks?.delete(lockKey);
  }
}

function normalizeInvoice(inv: StoredInvoice): StoredInvoice {
  if (!inv.escrowVault) inv.escrowVault = createEncryptedEscrowVault();
  if (!inv.delayVisibility) inv.delayVisibility = "public";
  if (typeof inv.workDelivered !== "boolean") inv.workDelivered = false;
  if (typeof inv.disputed !== "boolean") inv.disputed = false;
  return inv;
}

function getStore(): Map<string, StoredInvoice> {
  if (!g.__lateguardStore) {
    g.__lateguardStore = new Map();
  }
  if (!g.__lateguardLoaded) {
    g.__lateguardLoaded = true;
    try {
      if (fs.existsSync(DATA_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) as StoredInvoice[];
        for (const raw of parsed) {
          const inv = normalizeInvoice(raw);
          g.__lateguardStore.set(inv.id, inv);
        }
      }
    } catch {
      // Clean empty store — zero mock data
    }
  }
  return g.__lateguardStore;
}

function writeLocalDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const list = Array.from(getStore().values());
    fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2), "utf8");
  } catch {
    // Serverless read-only fs fallback
  }
}

export function isProductionDurableStorageRequired(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    process.env.VITEST !== "true" &&
    process.env.LATEGUARD_ALLOW_EPHEMERAL_STORAGE !== "true"
  );
}

function assertDurableStorageInProduction(redis: { url: string; token: string } | null): void {
  if (!redis && isProductionDurableStorageRequired()) {
    throw new Error(
      "DURABLE_STORAGE_REQUIRED: Upstash/Vercel KV Redis (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN) must be configured in production. Ephemeral memory/disk fallback is disabled."
    );
  }
}

export async function saveInvoiceToCloud(inv: StoredInvoice): Promise<void> {
  const redis = getRedisConfig();
  assertDurableStorageInProduction(redis);
  if (redis) {
    const res = await redisCommand(["HSET", REDIS_HASH_KEY, inv.id, JSON.stringify(inv)]);
    if (res === null) {
      throw new Error(
        "DURABLE_STORAGE_UNAVAILABLE: Redis write failed — aborting to prevent inconsistent state."
      );
    }
    getStore().set(inv.id, inv);
    return;
  }
  getStore().set(inv.id, inv);
  writeLocalDisk();
}

export async function loadInvoiceFromCloud(id: string): Promise<StoredInvoice | undefined> {
  const redis = getRedisConfig();
  assertDurableStorageInProduction(redis);
  if (redis) {
    const raw = await redisCommand(["HGET", REDIS_HASH_KEY, id]);
    if (raw === null) {
      const exists = await redisCommand(["HEXISTS", REDIS_HASH_KEY, id]);
      if (exists === null) {
        throw new Error(
          "DURABLE_STORAGE_UNAVAILABLE: Redis read failed — failing closed instead of serving stale memory."
        );
      }
      return undefined;
    }
    if (typeof raw === "string" && raw.trim().startsWith("{")) {
      const parsed = normalizeInvoice(JSON.parse(raw) as StoredInvoice);
      getStore().set(parsed.id, parsed);
      return parsed;
    }
    return undefined;
  }
  return getStore().get(id);
}

export async function listInvoicesFromCloud(): Promise<StoredInvoice[]> {
  const redis = getRedisConfig();
  assertDurableStorageInProduction(redis);
  if (redis) {
    const raw = await redisCommand(["HGETALL", REDIS_HASH_KEY]);
    if (raw === null) {
      throw new Error(
        "DURABLE_STORAGE_UNAVAILABLE: Redis list read failed — failing closed instead of serving stale memory."
      );
    }
    const entries: string[] = [];
    if (Array.isArray(raw)) {
      for (let i = 1; i < raw.length; i += 2) {
        if (typeof raw[i] === "string") entries.push(raw[i] as string);
      }
    } else if (raw && typeof raw === "object") {
      for (const val of Object.values(raw as Record<string, unknown>)) {
        if (typeof val === "string") entries.push(val);
      }
    }
    const freshList: StoredInvoice[] = [];
    for (const s of entries) {
      try {
        const parsed = normalizeInvoice(JSON.parse(s) as StoredInvoice);
        getStore().set(parsed.id, parsed);
        freshList.push(parsed);
      } catch {
        // Skip malformed entry
      }
    }
    return freshList.sort(
      (a, b) => new Date(b.createdAtIso).getTime() - new Date(a.createdAtIso).getTime()
    );
  }
  return Array.from(getStore().values()).sort(
    (a, b) => new Date(b.createdAtIso).getTime() - new Date(a.createdAtIso).getTime()
  );
}

// Synchronous helpers kept for unit tests and local compatibility
export function listInvoices(): StoredInvoice[] {
  return Array.from(getStore().values()).sort(
    (a, b) => new Date(b.createdAtIso).getTime() - new Date(a.createdAtIso).getTime()
  );
}

export function getInvoice(id: string): StoredInvoice | undefined {
  return getStore().get(id);
}

export async function createInvoice(
  input: Omit<
    StoredInvoice,
    "id" | "createdAtIso" | "status" | "escrowVault" | "lateFeeReleased" | "workDelivered" | "disputed"
  >
): Promise<StoredInvoice> {
  const year = new Date().getFullYear();
  let id = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
    const candidate = `INV-${year}-${suffix}`;
    const existing = await loadInvoiceFromCloud(candidate);
    if (!existing) {
      id = candidate;
      break;
    }
  }
  if (!id) {
    throw new Error("Unable to generate a unique invoice ID.");
  }
  const inv: StoredInvoice = {
    ...input,
    id,
    createdAtIso: new Date().toISOString(),
    escrowVault: createEncryptedEscrowVault(),
    workDelivered: false,
    disputed: false,
    lateFeeReleased: false,
    payoutLedger: [],
    status: "pending",
  };
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function markWorkDelivered(
  id: string,
  deliveryNote?: string
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv || inv.status !== "pending") return undefined;
  inv.workDelivered = true;
  inv.deliveredAtIso = new Date().toISOString();
  if (deliveryNote?.trim()) inv.deliveryNote = deliveryNote.trim();
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function toggleDispute(
  id: string,
  params: { disputed: boolean; reason?: string; clientWallet?: string; nowMs?: number }
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv || inv.status !== "pending") return undefined;
  const now = params.nowMs ?? Date.now();
  inv.disputed = params.disputed;
  if (params.disputed) {
    const openedAtIso = new Date(now).toISOString();
    const expiresAtIso = new Date(now + DISPUTE_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
    const cleanReason =
      params.reason?.trim() || "Client paused late-fee auto-release pending deliverable review.";
    inv.disputedAtIso = openedAtIso;
    inv.disputeExpiresAtIso = expiresAtIso;
    inv.disputeUsed = true;
    inv.disputeReason = cleanReason;
    // Never overwrite an existing verified funding binding
    if (params.clientWallet && !inv.verifiedFundingWallet && !inv.clientWallet) {
      inv.clientWallet = params.clientWallet;
    }
    inv.disputeHistory = [
      ...(inv.disputeHistory ?? []),
      {
        openedAtIso,
        expiresAtIso,
        reason: cleanReason,
        openedByWallet: params.clientWallet,
      },
    ];
  } else {
    if (inv.disputeHistory && inv.disputeHistory.length > 0) {
      const last = inv.disputeHistory[inv.disputeHistory.length - 1];
      if (!last.liftedAtIso) last.liftedAtIso = new Date(now).toISOString();
    }
    inv.disputeReason = undefined;
  }
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function cancelInvoiceAndRecordRefund(
  id: string,
  refundTxSig?: string
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv || inv.status === "settled") return undefined;
  inv.status = "cancelled";
  inv.cancelledAtIso = new Date().toISOString();
  if (refundTxSig) inv.refundTxSig = refundTxSig;
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function settleInvoice(
  id: string,
  params: {
    txSig: string;
    tokenSymbol: string;
    amountUsd: number;
    memoAttestation: string;
    clientWallet?: string;
    escrowSettlementTxSig?: string;
    settlementReceipt?: VerifiedPaymentReceipt;
    status?: "settled" | "settlement_pending_escrow";
  }
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) return undefined;
  inv.status = params.status ?? "settled";
  inv.disputed = false;
  if (inv.status === "settled") {
    inv.settledAtIso = new Date().toISOString();
  }
  inv.settledTxSig = params.txSig;
  inv.settledTokenSymbol = params.tokenSymbol;
  inv.settledAmountUsd = params.amountUsd;
  inv.memoAttestation = params.memoAttestation;
  if (params.settlementReceipt) inv.settlementReceipt = params.settlementReceipt;
  // Never overwrite an already-bound verifiedFundingWallet / clientWallet
  if (params.clientWallet && !inv.verifiedFundingWallet && !inv.clientWallet) {
    inv.clientWallet = params.clientWallet;
  }
  if (params.escrowSettlementTxSig) inv.escrowSettlementTxSig = params.escrowSettlementTxSig;
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function lockGoodFaithDeposit(
  id: string,
  params: {
    txSig: string;
    asset: "SOL" | "USDC";
    amountUi: number;
    clientWallet?: string;
    receipt?: VerifiedPaymentReceipt;
  }
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) return undefined;
  inv.depositLocked = true;
  inv.depositTxSig = params.txSig;
  inv.depositAsset = params.asset;
  inv.depositAmountUi = params.amountUi;
  if (params.receipt) {
    inv.depositReceipt = params.receipt;
    inv.verifiedDepositUsdc = Number(
      ((inv.verifiedDepositUsdc ?? 0) + params.receipt.amountUsdc).toFixed(6)
    );
    // Bind verifiedFundingWallet immutably on first verified funding receipt
    if (!inv.verifiedFundingWallet) {
      inv.verifiedFundingWallet = params.receipt.payerWallet;
    }
    if (!inv.clientWallet) {
      inv.clientWallet = inv.verifiedFundingWallet;
    }
  } else if (params.clientWallet && !inv.verifiedFundingWallet && !inv.clientWallet) {
    inv.clientWallet = params.clientWallet;
  }
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function recordLateFeeRelease(
  id: string,
  params: {
    daysLate: number;
    lateFeeUsd: number;
    releasedUsdDelta?: number;
    releasedUsdc?: number;
    releasedSol?: number;
    releaseTxSig?: string;
    note: string;
  }
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) return undefined;
  if (params.releaseTxSig) {
    inv.lateFeeReleased = true;
    inv.lateFeeReleaseTxSig = params.releaseTxSig;
    const deltaUsd = params.releasedUsdDelta ?? params.releasedUsdc ?? params.lateFeeUsd;
    inv.lateFeeReleasedUsd = Number(((inv.lateFeeReleasedUsd ?? 0) + deltaUsd).toFixed(2));
    if (params.releasedUsdc) {
      inv.lateFeeReleasedUsdc = Number(
        ((inv.lateFeeReleasedUsdc ?? 0) + params.releasedUsdc).toFixed(4)
      );
    }
    if (params.releasedSol) {
      inv.lateFeeReleasedSol = Number(
        ((inv.lateFeeReleasedSol ?? 0) + params.releasedSol).toFixed(6)
      );
    }
  }
  inv.delayRecord = {
    recordedAtIso: new Date().toISOString(),
    daysLate: params.daysLate,
    lateFeeUsd: params.lateFeeUsd,
    visibility: inv.delayVisibility,
    releasedUsdc: inv.lateFeeReleasedUsdc ?? params.releasedUsdc,
    releasedSol: inv.lateFeeReleasedSol ?? params.releasedSol,
    releaseTxSig: params.releaseTxSig ?? inv.lateFeeReleaseTxSig,
    note: params.note,
  };
  await saveInvoiceToCloud(inv);
  return inv;
}
