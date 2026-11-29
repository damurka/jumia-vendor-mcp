/**
 * Payout statement report (payouts.ts): row mapping, totals per currency
 * with paid/unpaid split, combining accounts, and paging. Fixtures follow the
 * published payout-statement response; no network.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { VendorApiClient } from "../src/client.ts";
import type { JsonRecord } from "../src/heuristics.ts";
import * as payouts from "../src/payouts.ts";

function statement(overrides: JsonRecord): JsonRecord {
  return {
    statementNumber: "KE00000-20261102",
    shopSid: "shop-1",
    createdAt: "2026-11-09 03:02:41",
    updatedAt: null,
    openingBalance: 0,
    itemRevenue: 1000,
    shipmentFee: -120,
    shipmentFeeCredit: 20,
    otherRevenueTotal: 0,
    feesTotal: 150,
    subtotal1: 850,
    refunds: 100,
    feesOnRefundsTotal: -15,
    subtotal2: 750,
    closingBalance: 0,
    guaranteeDeposit: 0,
    payout: { amount: 283.75, currency: "KES" },
    paid: true,
    paymentReference: "REF-1",
    subsidy: 0,
    subsidyRefund: 0,
    ...overrides,
  };
}

test("toRow keeps the amounts, payout and paid status", () => {
  const row = payouts.toRow(statement({}));
  assert.equal(row.currency, "KES");
  assert.equal(row.payout, 283.75);
  assert.equal(row.paid, true);
  assert.equal(row.amounts.itemRevenue, 1000);
  assert.equal(row.amounts.refunds, 100);
  assert.equal(row.paymentReference, "REF-1");
});

test("summariseStatements totals every field and splits payouts into paid and unpaid", () => {
  const rows = [
    statement({ statementNumber: "a" }),
    statement({ statementNumber: "b", paid: false, paymentReference: null, payout: { amount: 0, currency: "KES" }, itemRevenue: 0, refunds: 0 }),
    statement({ statementNumber: "c", payout: { amount: 283.75, currency: "KES" }, otherRevenueTotal: 50.1 }),
  ].map(payouts.toRow);
  const t = payouts.summariseStatements(rows).KES;
  assert.equal(t.statements, 3);
  assert.equal(t.paidStatements, 2);
  assert.equal(t.unpaidStatements, 0); // statement b is unpaid but its payout is 0
  assert.equal(t.zeroPayoutStatements, 1);
  assert.equal(t.payoutPaid, 567.5);
  assert.equal(t.payoutUnpaid, 0);
  assert.equal(t.amounts.itemRevenue, 2000);
  assert.equal(t.amounts.refunds, 200);
  assert.equal(t.amounts.otherRevenueTotal, 50.1);
});

test("combineTotals adds accounts per currency", () => {
  const a = payouts.summariseStatements([payouts.toRow(statement({}))]);
  const b = payouts.summariseStatements([
    payouts.toRow(statement({ payout: { amount: 100, currency: "KES" } })),
    payouts.toRow(statement({ payout: { amount: 5, currency: "USD" }, paid: false })),
  ]);
  const c = payouts.combineTotals([a, b]);
  assert.equal(c.KES.statements, 2);
  assert.equal(c.KES.payoutPaid, 383.75);
  assert.equal(c.USD.payoutUnpaid, 5);
  assert.equal(c.USD.unpaidStatements, 1);
});

test("fetchStatements follows the page count and asks for local currency by default", async () => {
  const calls: JsonRecord[] = [];
  const client = {
    async getPayoutStatements(options: JsonRecord) {
      calls.push(options);
      const page = Number(options.page);
      return {
        statements: page === 1 ? [statement({ statementNumber: "p1" })] : [statement({ statementNumber: "p2" })],
        page: { current: page, totalOfPages: 2 },
      };
    },
  } as unknown as VendorApiClient;
  const { rows, truncated } = await payouts.fetchStatements(client, { createdAfter: "2026-09-01" });
  assert.deepEqual(rows.map((r) => r.statementNumber), ["p1", "p2"]);
  assert.equal(truncated, false);
  assert.deepEqual(
    calls.map((c) => [c.page, c.currency, c.createdAfter, c.size]),
    [
      [1, "LOCAL", "2026-09-01", 1000],
      [2, "LOCAL", "2026-09-01", 1000],
    ],
  );
});

test("payoutReport sorts newest first and can leave out the statement rows", async () => {
  const client = {
    async getPayoutStatements() {
      return {
        statements: [statement({ statementNumber: "old", createdAt: "2026-10-05 03:00:00" }), statement({ statementNumber: "new", createdAt: "2026-11-23 03:00:00" })],
        page: { current: 1, totalOfPages: 1 },
      };
    },
  } as unknown as VendorApiClient;
  const full = await payouts.payoutReport(client, { createdAfter: "2026-09-01" });
  assert.deepEqual(full.statements?.map((s) => s.statementNumber), ["new", "old"]);
  const totalsOnly = await payouts.payoutReport(client, { createdAfter: "2026-09-01", includeStatements: false });
  assert.equal("statements" in totalsOnly, false);
  assert.equal(totalsOnly.totals.KES.statements, 2);
});
