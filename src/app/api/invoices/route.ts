import { NextRequest, NextResponse } from "next/server";
import { fetchDueDateFxRate, fetchFiatAndTokenPrices } from "@/lib/coingecko";
import { computeInvoiceValuation, DEFAULT_LATE_FEE_TIERS, type LateFeeTier } from "@/lib/late-fee";
import {
  createInvoice,
  getConfirmedLedgerBaseUnits,
  listInvoicesFromCloud,
  toPublicInvoice,
  toPublicLedgerSummary,
} from "@/lib/store";

export async function GET() {
  try {
    const invoices = await listInvoicesFromCloud();
    const uniqueFiats = Array.from(new Set(invoices.map((i) => i.freelancerCurrency)));
    const priceMap = new Map<string, Awaited<ReturnType<typeof fetchFiatAndTokenPrices>>>();

    await Promise.all(
      uniqueFiats.map(async (code) => {
        const p = await fetchFiatAndTokenPrices(code);
        priceMap.set(code, p);
      })
    );

    const enriched = await Promise.all(
      invoices.map(async (inv) => {
        const prices = priceMap.get(inv.freelancerCurrency)!;
        const { confirmedDepositBaseUnits, confirmedLateFeePaidBaseUnits } =
          getConfirmedLedgerBaseUnits(inv);
        const tempVal = computeInvoiceValuation({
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

        let dueDateFxRate = prices.usdToFiat;
        if (tempVal.daysLate > 0) {
          const hist = await fetchDueDateFxRate(inv.freelancerCurrency, tempVal.daysLate);
          if (hist.dueRate > 0) dueDateFxRate = hist.dueRate;
        }

        const valuation = computeInvoiceValuation({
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
          dueDateFxRate,
        });

        return {
          invoice: toPublicLedgerSummary(inv),
          valuation,
          liveFxRate: prices.usdToFiat,
          sourceEndpoint: prices.sourceEndpoint,
        };
      })
    );

    return NextResponse.json({ invoices: enriched });
  } catch (err) {
    return NextResponse.json(
      {
        error: "PROVIDER_UNAVAILABLE",
        message: err instanceof Error ? err.message : "Unable to load live invoice ledger.",
      },
      { status: 502 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      freelancerName?: string;
      freelancerWallet?: string;
      clientName?: string;
      clientEmail?: string;
      deliverable?: string;
      principalUsd?: number;
      freelancerCurrency?: string;
      dueDateIso?: string;
      tiers?: LateFeeTier[];
      goodFaithDepositPct?: number;
      delayVisibility?: "public" | "private";
    };

    const principalUsd = Number(body.principalUsd ?? 0);
    const wallet = body.freelancerWallet?.trim() ?? "";
    if (!body.clientName?.trim() || !body.deliverable?.trim() || principalUsd <= 0 || wallet.length < 32) {
      return NextResponse.json(
        {
          error:
            "Client name, deliverable, positive USD amount, and a valid recipient Solana wallet address are required.",
        },
        { status: 400 }
      );
    }

    const invoice = await createInvoice({
      freelancerName: body.freelancerName?.trim() || "Independent Contractor",
      freelancerWallet: wallet,
      clientName: body.clientName.trim(),
      clientEmail: body.clientEmail?.trim() || undefined,
      deliverable: body.deliverable.trim(),
      principalUsd,
      freelancerCurrency: (body.freelancerCurrency || "NGN").toUpperCase(),
      dueDateIso: body.dueDateIso || new Date(Date.now() + 7 * 86400_000).toISOString(),
      tiers: Array.isArray(body.tiers) && body.tiers.length > 0 ? body.tiers : DEFAULT_LATE_FEE_TIERS,
      goodFaithDepositPct: Math.min(50, Math.max(0, Number(body.goodFaithDepositPct ?? 10))),
      delayVisibility: body.delayVisibility === "private" ? "private" : "public",
      depositLocked: false,
    });

    return NextResponse.json({ invoice: toPublicInvoice(invoice) }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create invoice" },
      { status: 500 }
    );
  }
}
