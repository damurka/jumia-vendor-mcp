/**
 * Payout statement report, built on the public GET /payout-statement.
 *
 * One statement per shop per week: item revenue, shipping fees and credits,
 * other revenue, fees, refunds (and fees on refunds), subsidies, the payout
 * and whether it has been paid. The public API gives these totals only - no
 * per-order lines - so this shows where money went week by week, but cannot
 * tie a payment to a single order or claim.
 */
import type { VendorApiClient } from "./client.ts";
import type { JsonRecord } from "./heuristics.ts";

/** Amount fields of a statement that are summed in the report. */
export const AMOUNT_FIELDS = [
  "itemRevenue",
  "shipmentFee",
  "shipmentFeeCredit",
  "otherRevenueTotal",
  "feesTotal",
  "refunds",
  "feesOnRefundsTotal",
  "subsidy",
  "subsidyRefund",
] as const;

export type AmountField = (typeof AMOUNT_FIELDS)[number];

export interface StatementRow {
  statementNumber: string;
  shopSid: string;
  createdAt: string;
  currency: string;
  amounts: Record<AmountField, number>;
  openingBalance: number;
  closingBalance: number;
  payout: number;
  paid: boolean;
  paymentReference: string | null;
}

export interface CurrencyTotals {
  statements: number;
  amounts: Record<AmountField, number>;
  payoutPaid: number;
  payoutUnpaid: number;
  paidStatements: number;
  /** Unpaid statements with a non-zero payout - money still owed. */
  unpaidStatements: number;
  /** Statements with a payout of 0 (weeks with nothing to pay), not counted as paid or unpaid. */
  zeroPayoutStatements: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

export function toRow(s: JsonRecord): StatementRow {
  const amounts = Object.fromEntries(AMOUNT_FIELDS.map((f) => [f, num(s[f])])) as Record<AmountField, number>;
  return {
    statementNumber: String(s.statementNumber ?? ""),
    shopSid: String(s.shopSid ?? ""),
    createdAt: String(s.createdAt ?? ""),
    currency: String(s.payout?.currency ?? "?"),
    amounts,
    openingBalance: num(s.openingBalance),
    closingBalance: num(s.closingBalance),
    payout: num(s.payout?.amount),
    paid: !!s.paid,
    paymentReference: s.paymentReference ?? null,
  };
}

/** Totals per currency: every amount field, and payouts split into paid / unpaid. */
export function summariseStatements(rows: StatementRow[]): Record<string, CurrencyTotals> {
  const out: Record<string, CurrencyTotals> = {};
  for (const r of rows) {
    const t = (out[r.currency] ??= {
      statements: 0,
      amounts: Object.fromEntries(AMOUNT_FIELDS.map((f) => [f, 0])) as Record<AmountField, number>,
      payoutPaid: 0,
      payoutUnpaid: 0,
      paidStatements: 0,
      unpaidStatements: 0,
      zeroPayoutStatements: 0,
    });
    t.statements += 1;
    for (const f of AMOUNT_FIELDS) t.amounts[f] = round2(t.amounts[f] + r.amounts[f]);
    if (r.payout === 0) {
      t.zeroPayoutStatements += 1;
    } else if (r.paid) {
      t.payoutPaid = round2(t.payoutPaid + r.payout);
      t.paidStatements += 1;
    } else {
      t.payoutUnpaid = round2(t.payoutUnpaid + r.payout);
      t.unpaidStatements += 1;
    }
  }
  return out;
}

export function combineTotals(list: Array<Record<string, CurrencyTotals>>): Record<string, CurrencyTotals> {
  const out: Record<string, CurrencyTotals> = {};
  for (const totals of list) {
    for (const [currency, t] of Object.entries(totals)) {
      const o = (out[currency] ??= {
        statements: 0,
        amounts: Object.fromEntries(AMOUNT_FIELDS.map((f) => [f, 0])) as Record<AmountField, number>,
        payoutPaid: 0,
        payoutUnpaid: 0,
        paidStatements: 0,
        unpaidStatements: 0,
        zeroPayoutStatements: 0,
      });
      o.statements += t.statements;
      for (const f of AMOUNT_FIELDS) o.amounts[f] = round2(o.amounts[f] + t.amounts[f]);
      o.payoutPaid = round2(o.payoutPaid + t.payoutPaid);
      o.payoutUnpaid = round2(o.payoutUnpaid + t.payoutUnpaid);
      o.paidStatements += t.paidStatements;
      o.unpaidStatements += t.unpaidStatements;
      o.zeroPayoutStatements += t.zeroPayoutStatements;
    }
  }
  return out;
}

/** Every statement created on/after `createdAfter` (YYYY-MM-DD), following the page count. */
export async function fetchStatements(
  client: VendorApiClient,
  options: { createdAfter: string; paid?: boolean; currency?: "LOCAL" | "USD"; maxPages?: number },
): Promise<{ rows: StatementRow[]; truncated: boolean }> {
  const rows: StatementRow[] = [];
  const maxPages = options.maxPages ?? 50;
  for (let page = 1; page <= maxPages; page++) {
    const resp = await client.getPayoutStatements({
      createdAfter: options.createdAfter,
      paid: options.paid,
      currency: options.currency ?? "LOCAL",
      page,
      size: 1000,
    });
    for (const s of resp.statements ?? []) rows.push(toRow(s));
    const total = Number(resp.page?.totalOfPages ?? 1) || 1;
    if (page >= total || (resp.statements ?? []).length === 0) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

export async function payoutReport(
  client: VendorApiClient,
  options: { createdAfter: string; paid?: boolean; currency?: "LOCAL" | "USD"; includeStatements?: boolean },
) {
  const { rows, truncated } = await fetchStatements(client, options);
  rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return {
    createdAfter: options.createdAfter,
    truncated,
    totals: summariseStatements(rows),
    ...(options.includeStatements === false ? {} : { statements: rows }),
  };
}
