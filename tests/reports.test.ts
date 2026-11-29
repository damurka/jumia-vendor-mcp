/**
 * Server-side reports (reports.ts): reporting windows in local time, order
 * summaries, return reasons and amounts, batch-update detection, paging,
 * and combining accounts. Fixtures mirror the shapes the live orders API
 * returns; no network is used.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { VendorApiClient } from "../src/client.ts";
import type { JsonRecord } from "../src/heuristics.ts";
import * as reports from "../src/reports.ts";

// Saturday 2026-11-28 22:57 EAT
const NOW = new Date("2026-11-28T19:57:00Z");

function order(overrides: JsonRecord): JsonRecord {
  return {
    id: overrides.number,
    status: "DELIVERED",
    hasMultipleStatus: false,
    hasItemsFulfilledByJumia: false,
    isPrepayment: false,
    totalItems: 1,
    totalAmountLocal: { currency: "KES", value: 688 },
    createdAt: "2026-11-24T08:00:00Z",
    updatedAt: "2026-11-26T09:00:00Z",
    deliveryOption: "Pickup Station",
    shippingAddress: { region: "Nairobi", city: "Westlands" },
    ...overrides,
  };
}

function item(overrides: JsonRecord): JsonRecord {
  return {
    id: `item-${Math.random()}`,
    status: "RETURNED",
    paidPriceLocal: 559,
    shippingAmountLocal: 129,
    product: { name: "Silicone cover", sellerSku: "SKU-1" },
    statusDetail: null,
    ...overrides,
  };
}

/**
 * A fake GET /orders that behaves like the live one: filters by
 * createdAfter/createdBefore/status, pages by token, and - like the real
 * API - silently stops ~91 days after createdAfter when no createdBefore is given.
 */
function fakeClient(allOrders: JsonRecord[], itemsByOrderId: Record<string, JsonRecord[]> = {}, pageSize = 2) {
  const calls: JsonRecord[] = [];
  const client = {
    async getOrders(options: JsonRecord) {
      calls.push(options);
      const after = Date.parse(`${options.createdAfter}T00:00:00Z`);
      const before = options.createdBefore ? Date.parse(`${options.createdBefore}T00:00:00Z`) : after + 91 * 86_400_000;
      const statuses = options.status ? String(options.status).split(",") : null;
      const matching = allOrders.filter((o) => {
        const t = Date.parse(String(o.createdAt));
        return t >= after && t < before && (!statuses || statuses.includes(String(o.status)));
      });
      const offset = options.token ? Number(options.token) : 0;
      const page = matching.slice(offset, offset + pageSize);
      const last = offset + pageSize >= matching.length;
      return { orders: page, nextToken: last ? null : String(offset + pageSize), isLastPage: last };
    },
    async getOrderItems(orderId: string) {
      return [{ orderId, items: itemsByOrderId[orderId] ?? [] }];
    },
  } as unknown as VendorApiClient;
  return { client, calls };
}

// ----------------------------------------------------------------------
// Windows
// ----------------------------------------------------------------------

test("this_week starts Monday 00:00 EAT", () => {
  const w = reports.resolveWindow({}, NOW);
  assert.equal(w.start.toISOString(), "2026-11-22T21:00:00.000Z"); // Mon 23 Nov 00:00 EAT
  assert.equal(w.end.toISOString(), NOW.toISOString());
});

test("today, yesterday and last_week use local midnights", () => {
  assert.equal(reports.resolveWindow({ period: "today" }, NOW).start.toISOString(), "2026-11-27T21:00:00.000Z");
  const y = reports.resolveWindow({ period: "yesterday" }, NOW);
  assert.equal(y.start.toISOString(), "2026-11-26T21:00:00.000Z");
  assert.equal(y.end.toISOString(), "2026-11-27T21:00:00.000Z");
  const lw = reports.resolveWindow({ period: "last_week" }, NOW);
  assert.equal(lw.start.toISOString(), "2026-11-15T21:00:00.000Z");
  assert.equal(lw.end.toISOString(), "2026-11-22T21:00:00.000Z");
});

test("a Sunday still belongs to the week that started the previous Monday", () => {
  const sunday = new Date("2026-11-29T10:00:00Z");
  assert.equal(reports.resolveWindow({ period: "this_week" }, sunday).start.toISOString(), "2026-11-22T21:00:00.000Z");
});

test("since/until are local dates with an inclusive until", () => {
  const w = reports.resolveWindow({ since: "2026-11-23", until: "2026-11-28" }, NOW);
  assert.equal(w.start.toISOString(), "2026-11-22T21:00:00.000Z");
  assert.equal(w.end.toISOString(), "2026-11-28T21:00:00.000Z");
  assert.throws(() => reports.resolveWindow({ since: "23/11/2026" }, NOW), /YYYY-MM-DD/);
  assert.throws(() => reports.resolveWindow({ since: "2026-11-28", until: "2026-11-01" }, NOW), /on or after/);
});

// ----------------------------------------------------------------------
// Orders summary
// ----------------------------------------------------------------------

test("summariseOrders buckets by status date, placement date and what is still open", () => {
  const window = reports.resolveWindow({}, NOW);
  const orders = [
    order({ number: "1", status: "DELIVERED", updatedAt: "2026-11-27T10:00:00Z" }),
    order({ number: "2", status: "DELIVERED", updatedAt: "2026-11-27T11:00:00Z", totalItems: 2, totalAmountLocal: { currency: "KES", value: 1178 } }),
    order({ number: "3", status: "DELIVERED", updatedAt: "2026-11-20T10:00:00Z", createdAt: "2026-11-15T10:00:00Z" }), // last week
    order({ number: "4", status: "FAILED", updatedAt: "2026-11-28T08:00:00Z", createdAt: "2026-11-15T10:00:00Z" }),
    order({ number: "5", status: "SHIPPED", createdAt: "2026-11-16T05:00:00Z", updatedAt: "2026-11-18T10:00:00Z" }),
    order({ number: "6", status: "SHIPPED", createdAt: "2026-11-27T05:00:00Z", updatedAt: "2026-11-27T15:00:00Z" }),
    order({ number: "7", status: "PENDING", createdAt: "2026-11-28T10:00:00Z", updatedAt: "2026-11-28T10:00:00Z" }),
    order({ number: "8", status: "Multiple Status", hasMultipleStatus: true, updatedAt: "2026-11-27T15:10:42Z" }),
  ];
  const s = reports.summariseOrders(orders, window, NOW);

  assert.deepEqual(s.statusChangedInWindow.DELIVERED, { orders: 2, items: 3, amount: { KES: 1866 } });
  assert.equal(s.statusChangedInWindow.FAILED.orders, 1);
  assert.equal(s.statusChangedInWindow["Multiple Status"].orders, 1);
  assert.equal(s.statusChangedInWindow.SHIPPED.orders, 1); // order 6 shipped this week
  assert.equal(s.placedInWindow.orders, 5); // 1, 2, 6, 7, 8 - not 3 & 4 (placed 15 Nov) or 5 (16 Nov)
  assert.equal(s.openNow.SHIPPED.orders, 2);
  assert.equal(s.openNow.PENDING.orders, 1);
  assert.deepEqual(Object.keys(s.shippedAgeDays).sort(), ["0-3", "8-14"]);
});

test("combineOrderSummaries adds accounts together per status and currency", () => {
  const window = reports.resolveWindow({}, NOW);
  const a = reports.summariseOrders([order({ number: "1", updatedAt: "2026-11-27T10:00:00Z" })], window, NOW);
  const b = reports.summariseOrders(
    [
      order({ number: "2", updatedAt: "2026-11-27T10:00:00Z", totalAmountLocal: { currency: "KES", value: 1060 } }),
      order({ number: "3", updatedAt: "2026-11-27T10:00:00Z", totalAmountLocal: { currency: "UGX", value: 25000 } }),
    ],
    window,
    NOW,
  );
  const total = reports.combineOrderSummaries([a, b]);
  assert.deepEqual(total.statusChangedInWindow.DELIVERED, { orders: 3, items: 3, amount: { KES: 1748, UGX: 25000 } });
});

test("fetchOrders pages within each slice and asks for 300 at a time", async () => {
  const orders = ["1", "2", "3"].map((n) => order({ number: n, createdAt: "2026-11-20T10:00:00Z" }));
  const { client, calls } = fakeClient(orders);
  const result = await reports.fetchOrders(client, { createdAfter: new Date("2026-11-10T00:00:00Z"), until: NOW });
  assert.deepEqual(result.orders.map((o) => o.number), ["1", "2", "3"]);
  assert.equal(result.truncated, false);
  assert.equal(calls[0].createdAfter, "2026-11-10");
  assert.equal(calls[0].size, 300);
  assert.equal(calls[1].token, "2");
});

test("fetchOrders slices long ranges so the API's ~91-day cap can't drop recent orders", async () => {
  // A 90-day lookback before this week - exactly the case that lost orders live.
  const orders = [
    order({ number: "old", createdAt: "2026-08-25T10:00:00Z" }),
    order({ number: "mid", createdAt: "2026-10-15T10:00:00Z" }),
    order({ number: "recent", createdAt: "2026-11-27T13:36:25Z" }),
  ];
  const { client, calls } = fakeClient(orders);
  const result = await reports.fetchOrders(client, { createdAfter: new Date("2026-08-24T21:00:00Z"), until: NOW });
  assert.deepEqual(result.orders.map((o) => o.number).sort(), ["mid", "old", "recent"]);
  assert.ok(calls.every((c) => c.createdBefore), "every request must bound createdBefore");
  assert.ok(calls.length >= 4);
});

test("fetchOrders drops duplicates where slices overlap", async () => {
  const boundary = order({ number: "edge", createdAt: "2026-11-09T23:30:00Z" });
  const { client } = fakeClient([boundary]);
  const result = await reports.fetchOrders(client, { createdAfter: new Date("2026-10-10T00:00:00Z"), until: NOW });
  assert.deepEqual(result.orders.map((o) => o.number), ["edge"]);
});

test("fetchOrders stops at maxOrders and says it truncated", async () => {
  const orders = ["1", "2", "3"].map((n) => order({ number: n, createdAt: "2026-11-20T10:00:00Z" }));
  const { client } = fakeClient(orders);
  const result = await reports.fetchOrders(client, { createdAfter: new Date("2026-11-10T00:00:00Z"), until: NOW, maxOrders: 2 });
  assert.equal(result.orders.length, 2);
  assert.equal(result.truncated, true);
});

// ----------------------------------------------------------------------
// Returns
// ----------------------------------------------------------------------

test("returnRowsFromItems keeps failed/returned items with reason, comment and amounts", () => {
  const o = order({ number: "100000001", status: "RETURNED", updatedAt: "2026-11-22T22:03:55Z", createdAt: "2026-11-09T06:21:28Z" });
  const rows = reports.returnRowsFromItems(
    o,
    [
      item({
        paidPriceLocal: 1260,
        shippingAmountLocal: 204,
        product: { name: "Itel S23 Plus flip case", sellerSku: "ITEL-S23" },
        statusDetail: [
          {
            status: "Returned",
            reason: "The issue reported doesn't exist",
            damageResponsibility: "NONE",
            damageLevelReason: null,
            issueVerificationComments: "Correct item delivered as advertised",
          },
        ],
      }),
      item({ status: "DELIVERED" }),
    ],
    3,
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ...rows[0] },
    {
      orderNumber: "100000001",
      itemStatus: "RETURNED",
      statusDate: "2026-11-23", // 01:03 EAT on Monday
      orderPlaced: "2026-11-09",
      product: "Itel S23 Plus flip case",
      sellerSku: "ITEL-S23",
      productAmount: 1260,
      shippingAmount: 204,
      currency: "KES",
      reason: "The issue reported doesn't exist",
      comment: "Correct item delivered as advertised",
      responsibility: "NONE",
      damage: null,
    },
  );
});

test("groupReturnRows totals items and amounts per status and reason", () => {
  const base = {
    orderNumber: "1",
    statusDate: "2026-11-27",
    orderPlaced: "2026-11-20",
    product: "p",
    sellerSku: "s",
    currency: "KES",
    comment: null,
    responsibility: null,
    damage: null,
  };
  const groups = reports.groupReturnRows([
    { ...base, itemStatus: "RETURNED", reason: "Size is correct but doesn't fit as expected", productAmount: 559, shippingAmount: 129 },
    { ...base, itemStatus: "RETURNED", reason: "Size is correct but doesn't fit as expected", productAmount: 1260, shippingAmount: 204 },
    { ...base, itemStatus: "RETURNED", reason: "I changed my mind", productAmount: 559, shippingAmount: 100 },
    { ...base, itemStatus: "FAILED", reason: "(no reason given)", productAmount: 2375, shippingAmount: 129 },
  ]);
  assert.deepEqual(groups[0], { itemStatus: "FAILED", reason: "(no reason given)", items: 1, productAmount: { KES: 2375 }, totalAmount: { KES: 2504 } });
  assert.deepEqual(groups[1], {
    itemStatus: "RETURNED",
    reason: "Size is correct but doesn't fit as expected",
    items: 2,
    productAmount: { KES: 1819 },
    totalAmount: { KES: 2152 },
  });
});

test("findBatchUpdates flags many orders sharing one status minute", () => {
  const batch = Array.from({ length: 12 }, (_, i) => order({ number: `b${i}`, updatedAt: `2026-11-27T15:10:4${i % 3}Z` }));
  const single = [order({ number: "s1", updatedAt: "2026-11-24T10:56:33Z" })];
  assert.deepEqual(reports.findBatchUpdates([...batch, ...single]), [{ updatedAtMinute: "2026-11-27T15:10 UTC", orders: 12 }]);
});

test("returnsReport covers failed, returned and the returned items of mixed-status orders in the window", async () => {
  const orders = [
    order({ id: "o1", number: "1", status: "RETURNED", updatedAt: "2026-11-27T10:00:00Z" }),
    order({ id: "o2", number: "2", status: "FAILED", updatedAt: "2026-11-25T10:00:00Z", totalAmountLocal: { currency: "KES", value: 2504 } }),
    order({ id: "o3", number: "3", status: "Multiple Status", hasMultipleStatus: true, updatedAt: "2026-11-27T15:10:41Z", totalItems: 3 }),
    order({ id: "o4", number: "4", status: "RETURNED", updatedAt: "2026-11-10T10:00:00Z" }), // outside window
    order({ id: "o5", number: "5", status: "DELIVERED", updatedAt: "2026-11-27T10:00:00Z" }),
  ];
  const { client } = fakeClient(orders, {
    o1: [item({ statusDetail: [{ reason: "I changed my mind" }] })],
    o2: [item({ status: "FAILED", paidPriceLocal: 2375, shippingAmountLocal: 129 })],
    o3: [item({ status: "DELIVERED" }), item({ statusDetail: [{ reason: "I changed my mind" }], shippingAmountLocal: 80 }), item({ status: "DELIVERED" })],
  });
  const result = await reports.returnsReport(client, reports.resolveWindow({}, NOW));

  assert.equal(result.coverage.ordersMatched, 3);
  assert.deepEqual(result.totals.RETURNED, { items: 2, productAmount: { KES: 1118 }, totalAmount: { KES: 1327 } });
  assert.deepEqual(result.totals.FAILED, { items: 1, productAmount: { KES: 2375 }, totalAmount: { KES: 2504 } });
  assert.equal(result.byReason.find((g) => g.reason === "I changed my mind")?.items, 2);
  assert.equal((result as { rows?: unknown[] }).rows?.length, 3);
});

// ----------------------------------------------------------------------
// Pending shipments
// ----------------------------------------------------------------------

test("pendingShipments splits what to pack from what is packed or at Jumia's warehouse", async () => {
  const orders = [
    order({ id: "p1", number: "100000002", status: "PENDING", isPrepayment: true, createdAt: "2026-11-28T10:57:58Z" }),
    order({ id: "p2", number: "100000003", status: "PENDING", hasItemsFulfilledByJumia: true, createdAt: "2026-11-27T09:12:06Z" }),
    order({ id: "p3", number: "100000004", status: "READY_TO_SHIP", createdAt: "2026-11-28T09:57:04Z" }),
  ];
  const { client, calls } = fakeClient(orders, {
    p1: [item({ id: "it1", status: "PENDING", product: { name: "iPhone 14 Pro Max cover", sellerSku: "IP14" } })],
  });
  const result = await reports.pendingShipments(client, { now: NOW });

  assert.equal(calls[0].status, "PENDING,READY_TO_SHIP");
  assert.equal(result.groups.toPack.orders, 1);
  assert.equal(result.groups.readyToShip.orders, 1);
  assert.equal(result.groups.atJumiaWarehouse.orders, 1);
  assert.deepEqual(result.orders.map((o) => o.orderNumber), ["100000003", "100000004", "100000002"]); // oldest first
  const p1 = result.orders.find((o) => o.orderNumber === "100000002");
  assert.equal(p1?.prepaid, true);
  assert.equal(p1?.hoursWaiting, 8);
  assert.deepEqual(p1?.items[0], {
    orderItemId: "it1",
    product: "iPhone 14 Pro Max cover",
    sellerSku: "IP14",
    price: 559,
    fulfilledByJumia: false,
    trackingNumber: null,
  });
});
