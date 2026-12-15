import crypto from "crypto";
import { PublicKey } from "@solana/web3.js";
import type { NextRequest } from "next/server";

export const SESSION_COOKIE_NAME = "lateguard_wallet_session";
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// Ed25519 SubjectPublicKeyInfo ASN.1 DER prefix for raw 32-byte keys
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function getSigningSecret(): string {
  const s =
    process.env.LATEGUARD_SESSION_SECRET?.trim() ||
    process.env.LATEGUARD_ESCROW_SECRET?.trim() ||
    "";
  if (!s) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("LATEGUARD_ESCROW_SECRET or LATEGUARD_SESSION_SECRET must be set in production.");
    }
    return "lateguard-local-dev-session-secret";
  }
  return s;
}

function hmacHex(payload: string): string {
  return crypto.createHmac("sha256", getSigningSecret()).update(payload).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function createWalletChallenge(wallet: string, host: string): {
  nonce: string;
  expiresAt: number;
  message: string;
  challengeToken: string;
} {
  // Validate Solana public key format
  const pk = new PublicKey(wallet);
  const canonicalWallet = pk.toBase58();
  const nonce = crypto.randomBytes(16).toString("hex");
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  const message = [
    "Sign in to LateGuard (Solana Invoice Protection)",
    `Domain: ${host}`,
    `Wallet: ${canonicalWallet}`,
    `Nonce: ${nonce}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
  ].join("\n");

  const payload = Buffer.from(
    JSON.stringify({ wallet: canonicalWallet, nonce, expiresAt, message }),
    "utf8"
  ).toString("base64url");
  const sig = hmacHex(`challenge:${payload}`);
  return {
    nonce,
    expiresAt,
    message,
    challengeToken: `${payload}.${sig}`,
  };
}

export function verifyWalletChallengeSignature(params: {
  wallet: string;
  signatureBase64: string;
  challengeToken: string;
}): { ok: true; wallet: string } | { ok: false; error: string } {
  try {
    const [payloadB64, sigHex] = params.challengeToken.split(".");
    if (!payloadB64 || !sigHex) return { ok: false, error: "Malformed challenge token." };
    const expected = hmacHex(`challenge:${payloadB64}`);
    if (!safeEqualHex(expected, sigHex)) {
      return { ok: false, error: "Invalid challenge token signature." };
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      wallet: string;
      expiresAt: number;
      message: string;
    };
    if (Date.now() > parsed.expiresAt) {
      return { ok: false, error: "Sign-in challenge expired. Please try again." };
    }
    const canonicalWallet = new PublicKey(params.wallet).toBase58();
    if (parsed.wallet !== canonicalWallet) {
      return { ok: false, error: "Wallet address does not match sign-in challenge." };
    }

    const rawPubkey = new PublicKey(canonicalWallet).toBytes();
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawPubkey)]);
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    const sigBytes = Buffer.from(params.signatureBase64, "base64");
    const msgBytes = Buffer.from(parsed.message, "utf8");
    const valid = crypto.verify(null, msgBytes, keyObj, sigBytes);
    if (!valid) {
      return { ok: false, error: "Solana Ed25519 signature verification failed." };
    }
    return { ok: true, wallet: canonicalWallet };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to verify wallet signature.",
    };
  }
}

export function createSessionCookieValue(wallet: string): string {
  const canonicalWallet = new PublicKey(wallet).toBase58();
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ wallet: canonicalWallet, exp }), "utf8").toString(
    "base64url"
  );
  const sig = hmacHex(`session:${payload}`);
  return `${payload}.${sig}`;
}

export function getVerifiedSessionWallet(req: NextRequest): string | null {
  try {
    const raw = req.cookies.get(SESSION_COOKIE_NAME)?.value;
    if (!raw) return null;
    const [payloadB64, sigHex] = raw.split(".");
    if (!payloadB64 || !sigHex) return null;
    const expected = hmacHex(`session:${payloadB64}`);
    if (!safeEqualHex(expected, sigHex)) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      wallet?: string;
      exp?: number;
    };
    if (!parsed.wallet || !parsed.exp || Date.now() > parsed.exp) return null;
    return new PublicKey(parsed.wallet).toBase58();
  } catch {
    return null;
  }
}
