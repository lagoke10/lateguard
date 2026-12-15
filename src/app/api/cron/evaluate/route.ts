import { NextRequest, NextResponse } from "next/server";
import { evaluateInvoiceLateFeeRelease } from "@/lib/auto-release-worker";
import { isDisputePauseActive, listInvoicesFromCloud } from "@/lib/store";

function isAuthorizedCron(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return process.env.NODE_ENV !== "production";
  }
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const querySecret = req.nextUrl.searchParams.get("secret")?.trim() || "";
  return bearer === secret || querySecret === secret;
}

export async function GET(req: NextRequest) {
  if (!isAuthorizedCron(req)) {
    return NextResponse.json(
      { error: "UNAUTHORIZED", message: "Valid CRON_SECRET is required." },
      { status: 401 }
    );
  }

  const invoices = await listInvoicesFromCloud();
  // Include ALL pending refunds, pending final settlement releases, unresolved payout attempts, AND overdue invoices
  const eligible = invoices.filter((i) => {
    const hasUnresolvedPayout = (i.payoutLedger ?? []).some(
      (p) =>
        p.status === "pending_submit" ||
        p.status === "submitted" ||
        p.status === "outcome_unknown" ||
        (p.status === "confirmed" && !p.appliedToLedger)
    );
    if (
      hasUnresolvedPayout ||
      i.status === "refund_pending" ||
      i.status === "settlement_pending_escrow"
    ) {
      return true;
    }
    return i.status === "pending" && i.workDelivered && !isDisputePauseActive(i);
  });

  const results = [];
  for (const inv of eligible) {
    try {
      const res = await evaluateInvoiceLateFeeRelease(inv);
      results.push({ invoiceId: inv.id, ...res });
    } catch (err) {
      results.push({
        invoiceId: inv.id,
        actionTaken: "error",
        message: err instanceof Error ? err.message : "Evaluation failed",
      });
    }
  }

  return NextResponse.json({
    ok: true,
    checkedAt: new Date().toISOString(),
    checkedCount: eligible.length,
    results,
  });
}
