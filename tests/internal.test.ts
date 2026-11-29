/**
 * EXPERIMENTAL internal-API client (experimental branch only): the exact
 * URLs, query parameters and bearer token it sends, against a fake network.
 * Nothing here calls Jumia.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { TokenManager } from "../src/auth.ts";
import { DEFAULT_PROMOTIONS_BASE_URL, DEFAULT_TRANSACTIONS_BASE_URL, InternalApi } from "../src/internal.ts";

function fakeApi(body: unknown = { ok: true }, status = 200) {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const tokens = { getAccessToken: async () => "access-token-123" } as unknown as TokenManager;
  const fetchFn = (async (url: URL | string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), method: String(init?.method), auth: headers.Authorization ?? null });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { api: new InternalApi(tokens, { fetchFn }), calls };
}

test("account statement: transactions host, shop and statement in the path, currency in the query", async () => {
  const { api, calls } = fakeApi({ lines: [] });
  assert.deepEqual(await api.getAccountStatement("shop-1", "stmt-9"), { lines: [] });
  assert.equal(calls[0].url, `${DEFAULT_TRANSACTIONS_BASE_URL}/api/transactions/shop-1/account-statements/stmt-9?currency=local`);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].auth, "Bearer access-token-123");
});

test("promotion revenue and product KPIs: promotions host with days, client code and size", async () => {
  const { api, calls } = fakeApi();
  await api.getPromotionRevenue("shop-1", 30, "jumia-ke");
  await api.getPromotionProductKpis("shop-1", 7, 20);
  assert.equal(calls[0].url, `${DEFAULT_PROMOTIONS_BASE_URL}/api/productPromotionKpi/getProductRevenue/shop-1?days=30&businessClientCode=jumia-ke`);
  assert.equal(calls[1].url, `${DEFAULT_PROMOTIONS_BASE_URL}/api/productPromotionKpi/getAllProductKpis/shop-1?size=20&days=7`);
});

test("ids are URL-encoded", async () => {
  const { api, calls } = fakeApi();
  await api.getAccountStatement("shop/1", "a b");
  assert.equal(calls[0].url, `${DEFAULT_TRANSACTIONS_BASE_URL}/api/transactions/shop%2F1/account-statements/a%20b?currency=local`);
});

test("a refused call surfaces as an error instead of being retried", async () => {
  const { api, calls } = fakeApi({ error: "forbidden" }, 403);
  await assert.rejects(() => api.getPromotionProductKpis("shop-1", 7, 4));
  assert.equal(calls.length, 1);
});

function kpiRow(sid: string, items: number, gmv: number, pv: number, start = "2026-10-29T23:00:00Z", end = "2026-11-30T23:59:00Z") {
  return {
    sid,
    productName: `Product ${sid}`,
    sellerSku: `SKU-${sid}`,
    currency: "KES",
    periodModel: { startDate: start, endDate: end },
    kpiResponseModels: [
      { kpiName: "gross_items_campaign", kpiValue: String(items) },
      { kpiName: "gmv_campaign", kpiValue: String(gmv) },
      { kpiName: "pv_campaign", kpiValue: String(pv) },
    ],
  };
}

test("all pages: follows 0-based pages until the last one", async () => {
  const pages = [[kpiRow("a", 1, 100, 5)], [kpiRow("b", 2, 300, 9)], [kpiRow("c", 0, 0, 40)]];
  const seen: string[] = [];
  const tokens = { getAccessToken: async () => "t" } as unknown as TokenManager;
  const fetchFn = (async (url: URL | string) => {
    const page = Number(new URL(String(url)).searchParams.get("page"));
    seen.push(String(page));
    return new Response(JSON.stringify({ content: pages[page], last: page === pages.length - 1, totalElements: 3 }), { status: 200 });
  }) as unknown as typeof fetch;
  const all = await new InternalApi(tokens, { fetchFn }).getAllPromotionProductKpis("shop-1", 30);
  assert.deepEqual(seen, ["0", "1", "2"]);
  assert.equal(all.rows.length, 3);
  assert.equal(all.stoppedBecause, "last page");
});

test("all pages: stops if the API ignores page and repeats itself", async () => {
  const tokens = { getAccessToken: async () => "t" } as unknown as TokenManager;
  const fetchFn = (async () => new Response(JSON.stringify({ content: [kpiRow("a", 1, 100, 5)], last: false }), { status: 200 })) as unknown as typeof fetch;
  const all = await new InternalApi(tokens, { fetchFn }).getAllPromotionProductKpis("shop-1", 30);
  assert.equal(all.rows.length, 1);
  assert.match(all.stoppedBecause, /ignores page/);
});

test("summarisePromotions: totals, campaign windows, top products, duplicates counted once", async () => {
  const { summarisePromotions } = await import("../src/internal.ts");
  const rows = [
    kpiRow("clipper", 1, 4455, 39, "2026-09-13T23:00:00Z", "2026-09-20T10:00:00Z"),
    kpiRow("clipper", 1, 4455, 37, "2026-09-13T23:00:00Z", "2026-09-20T10:00:00Z"), // repeated by the API
    kpiRow("chair", 1, 9619, 26),
    kpiRow("cover", 3, 3180, 13),
    kpiRow("headphones", 0, 0, 29),
  ];
  const s = summarisePromotions(rows, 2);
  assert.equal(s.duplicatesRemoved, 1);
  assert.deepEqual(s.totals, { entries: 4, itemsSold: 5, revenue: 17254, pageViews: 107, products: 4, productsWithSales: 3 });
  assert.deepEqual(s.topProducts.map((p) => p.sellerSku), ["SKU-chair", "SKU-clipper"]);
  assert.equal(s.campaigns.length, 2);
  assert.equal(s.campaigns[0]!.window, "2026-10-29 to 2026-11-30");
  assert.deepEqual(s.noSalesWithMostViews.map((p) => p.sellerSku), ["SKU-headphones"]);
});

test("buildSubscription: 10% off rounded down, current stock as promo stock, min stock and minimum selling price respected", async () => {
  const { buildSubscription } = await import("../src/internal.ts");
  const bc = (price: number, msp: number | null = null) => [{ code: "jumia-ke", price, minimumSellingPrice: msp }];
  const { items, skipped } = buildSubscription(
    [
      { sid: "a", sellerSku: "A", price: 7800, stock: 50, businessClients: bc(7800) },
      { sid: "b", sellerSku: "B", price: 559, stock: 9, businessClients: bc(559) },
      { sid: "c", sellerSku: "C", price: 3000, stock: 100, businessClients: bc(3000, 3000) },
      { sid: "d", sellerSku: "D", price: 4500, stock: null, businessClients: bc(4500) },
      { sid: "e", sellerSku: "E", price: 680, stock: 3, businessClients: bc(680) },
    ],
    { discountPercent: 10, slotSid: "slot-1", minStock: 5 },
  );
  assert.deepEqual(items, [
    { sid: "a", price: 7020, stock: 50, promotionSlotSid: "slot-1" },
    { sid: "b", price: 503, stock: 9, promotionSlotSid: "slot-1" },
  ]);
  assert.deepEqual(skipped.map((s) => s.sellerSku), ["C", "D", "E"]);
  assert.match(skipped[0]!.reason, /minimum selling price 3000/);
});

test("minStockOf reads the campaign's available_stock criterion", async () => {
  const { minStockOf } = await import("../src/internal.ts");
  assert.equal(minStockOf({ promotionEligibilityCriteria: [{ type: "product", criterias: [{ name: "available_stock", values: ["5"] }] }] }), 5);
  assert.equal(minStockOf({}), 1);
});

test("currentPrice uses a running sale price; the discount is taken off it", async () => {
  const { currentPrice, buildSubscription } = await import("../src/internal.ts");
  const now = Date.parse("2026-11-29T12:00:00Z");
  const bc = (o: object) => ({ businessClients: [{ code: "jumia-ke", ...o }] });
  assert.equal(currentPrice(bc({ price: 2000, salePrice: 1700 }), now), 1700);
  assert.equal(currentPrice(bc({ price: 2000, salePrice: 1700, salePriceEndAt: "2026-11-01T00:00:00Z" }), now), 2000);
  assert.equal(currentPrice(bc({ price: 2000, salePrice: 1700, salePriceStartAt: "2026-12-01T00:00:00Z" }), now), 2000);
  assert.equal(currentPrice(bc({ price: 2000, salePrice: null }), now), 2000);
  const { items } = buildSubscription([{ sid: "x", sellerSku: "X", stock: 10, ...bc({ price: 2000, salePrice: 1700 }) }], { discountPercent: 10, slotSid: "s", minStock: 5 });
  assert.equal(items[0]!.price, 1530);
});
