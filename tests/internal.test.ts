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
