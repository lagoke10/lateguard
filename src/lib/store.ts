import fs from "fs";
import path from "path";
import { type LateFeeTier } from "./late-fee";
import { createEncryptedEscrowVault, type EncryptedEscrowVault } from "./escrow-vault";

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
  depositTxSig?: string;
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
  delayRecord?: DelayRecord;
  status: "pending" | "settled" | "cancelled";
  cancelledAtIso?: string;
  refundTxSig?: string;
  settledAtIso?: string;
  settledTokenSymbol?: string;
  settledAmountUsd?: number;
  settledTxSig?: string;
  escrowSettlementTxSig?: string;
  memoAttestation?: string;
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

export interface PublicInvoice extends Omit<StoredInvoice, "escrowVault"> {
  escrowPublicKey: string;
}

export function toPublicInvoice(inv: StoredInvoice): PublicInvoice {
  const { escrowVault, ...rest } = inv;
  return {
    ...rest,
    escrowPublicKey: escrowVault.publicKey,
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
};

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

export async function saveInvoiceToCloud(inv: StoredInvoice): Promise<void> {
  getStore().set(inv.id, inv);
  writeLocalDisk();
  await redisCommand(["HSET", REDIS_HASH_KEY, inv.id, JSON.stringify(inv)]);
}

export async function loadInvoiceFromCloud(id: string): Promise<StoredInvoice | undefined> {
  const redis = getRedisConfig();
  if (redis) {
    const raw = await redisCommand(["HGET", REDIS_HASH_KEY, id]);
    if (typeof raw === "string" && raw.trim().startsWith("{")) {
      try {
        const parsed = normalizeInvoice(JSON.parse(raw) as StoredInvoice);
        getStore().set(parsed.id, parsed);
        return parsed;
      } catch {
        // Fallback to local map
      }
    }
  }
  return getStore().get(id);
}

export async function listInvoicesFromCloud(): Promise<StoredInvoice[]> {
  const redis = getRedisConfig();
  if (redis) {
    const raw = await redisCommand(["HGETALL", REDIS_HASH_KEY]);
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
    for (const s of entries) {
      try {
        const parsed = normalizeInvoice(JSON.parse(s) as StoredInvoice);
        getStore().set(parsed.id, parsed);
      } catch {
        // Skip malformed entry
      }
    }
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
  const num = Math.floor(1000 + Math.random() * 8999);
  const id = `INV-${new Date().getFullYear()}-${num}`;
  const inv: StoredInvoice = {
    ...input,
    id,
    createdAtIso: new Date().toISOString(),
    escrowVault: createEncryptedEscrowVault(),
    workDelivered: false,
    disputed: false,
    lateFeeReleased: false,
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
    if (params.clientWallet) inv.clientWallet = params.clientWallet;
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
  }
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) return undefined;
  inv.status = "settled";
  inv.disputed = false;
  inv.settledAtIso = new Date().toISOString();
  inv.settledTxSig = params.txSig;
  inv.settledTokenSymbol = params.tokenSymbol;
  inv.settledAmountUsd = params.amountUsd;
  inv.memoAttestation = params.memoAttestation;
  if (params.clientWallet) inv.clientWallet = params.clientWallet;
  if (params.escrowSettlementTxSig) inv.escrowSettlementTxSig = params.escrowSettlementTxSig;
  await saveInvoiceToCloud(inv);
  return inv;
}

export async function lockGoodFaithDeposit(
  id: string,
  params: { txSig: string; asset: "SOL" | "USDC"; amountUi: number; clientWallet?: string }
): Promise<StoredInvoice | undefined> {
  const inv = await loadInvoiceFromCloud(id);
  if (!inv) return undefined;
  inv.depositLocked = true;
  inv.depositTxSig = params.txSig;
  inv.depositAsset = params.asset;
  inv.depositAmountUi = params.amountUi;
  if (params.clientWallet) inv.clientWallet = params.clientWallet;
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
