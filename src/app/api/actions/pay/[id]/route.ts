import { NextRequest, NextResponse } from "next/server";
import { fetchFiatAndTokenPrices } from "@/lib/coingecko";
import { computeInvoiceValuation } from "@/lib/late-fee";
import { loadInvoiceFromCloud } from "@/lib/store";

const ACTION_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept-Encoding",
  "X-Action-Version": "2.1.3",
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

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
    return NextResponse.json({ error: "Invoice not found" }, { status: 404, headers: ACTION_HEADERS });
  }

  const prices = await fetchFiatAndTokenPrices(inv.freelancerCurrency);
  const val = computeInvoiceValuation({
    principalUsd: inv.principalUsd,
    dueDateIso: inv.dueDateIso,
    tiers: inv.tiers,
    goodFaithDepositPct: inv.goodFaithDepositPct,
    depositLocked: inv.depositLocked,
    status: inv.status === "settled" ? "settled" : "pending",
    settledAtIso: inv.settledAtIso,
    liveFxRate: prices.usdToFiat,
  });

  const statusText =
    inv.status === "settled"
      ? "Already Settled on Solana"
      : inv.status === "cancelled"
        ? "Cancelled & Escrow Refunded"
        : inv.disputed
          ? "Dispute Pause Active (Late Fees Frozen)"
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
                  ).toFixed(2)})`,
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
