/**
 * EXPERIMENTAL / UNOFFICIAL - experimental branch only, never on main.
 *
 * Read-only calls to the internal APIs that the Vendor Center web portal
 * itself uses. These are NOT part of Jumia's published seller API
 * (https://vendorcenter.jumia.com/api-docs/): undocumented, unsupported,
 * possibly outside what Jumia permits for programmatic use, and liable to
 * change or disappear without notice. Endpoints were read from the portal's
 * own network requests (2026-11-29).
 *
 * Authentication is an assumption: the same bearer token as the public API
 * (the account's Self Authorization application). If the internal hosts only
 * accept a logged-in browser session, every call fails with 401/403 - this
 * module deliberately has no way to use a browser session.
 */
import type { TokenManager } from "./auth.ts";
import type { JsonRecord } from "./heuristics.ts";
import { VendorApiHttp } from "./http.ts";

export const DEFAULT_TRANSACTIONS_BASE_URL = "https://api-vcs-services.jumia.com";
export const DEFAULT_PROMOTIONS_BASE_URL = "https://api-promotion-services.jumia.com";

export const EXPERIMENTAL_NOTE =
  "EXPERIMENTAL, UNOFFICIAL: uses an internal Vendor Center portal API, not Jumia's published seller API. " +
  "It may stop working or be refused at any time.";

export class InternalApi {
  private readonly transactions: VendorApiHttp;
  private readonly promotions: VendorApiHttp;

  constructor(
    tokenManager: TokenManager,
    options: { transactionsBaseUrl?: string; promotionsBaseUrl?: string; fetchFn?: typeof fetch } = {},
  ) {
    // The internal promotion KPIs are slow for big shops (90 days on a large shop took > 30 s).
    const common = { rateLimitRps: 3, rateLimitRpm: 150, maxRetries: 1, fetchFn: options.fetchFn, timeoutMs: 120_000 };
    this.transactions = new VendorApiHttp(
      options.transactionsBaseUrl ?? process.env.JUMIA_INTERNAL_TRANSACTIONS_URL ?? DEFAULT_TRANSACTIONS_BASE_URL,
      tokenManager,
      common,
    );
    this.promotions = new VendorApiHttp(
      options.promotionsBaseUrl ?? process.env.JUMIA_INTERNAL_PROMOTIONS_URL ?? DEFAULT_PROMOTIONS_BASE_URL,
      tokenManager,
      common,
    );
  }

  /** GET /api/transactions/{shopId}/account-statements/{statementId}?currency=local|usd */
  async getAccountStatement(shopId: string, statementId: string, currency: "local" | "usd" = "local"): Promise<JsonRecord> {
    const resp = await this.transactions.request(
      "GET",
      `/api/transactions/${encodeURIComponent(shopId)}/account-statements/${encodeURIComponent(statementId)}`,
      { params: { currency } },
    );
    return resp.json();
  }

  /** GET /api/productPromotionKpi/getProductRevenue/{shopId}?days=&businessClientCode= */
  async getPromotionRevenue(shopId: string, days: number, businessClientCode: string): Promise<JsonRecord> {
    const resp = await this.promotions.request(
      "GET",
      `/api/productPromotionKpi/getProductRevenue/${encodeURIComponent(shopId)}`,
      { params: { days, businessClientCode } },
    );
    return resp.json();
  }

  /** GET /api/productPromotionKpi/getAllProductKpis/{shopId}?size=&days=&page= (Spring-style page, 0-based) */
  async getPromotionProductKpis(shopId: string, days: number, size: number, page?: number): Promise<JsonRecord> {
    const resp = await this.promotions.request(
      "GET",
      `/api/productPromotionKpi/getAllProductKpis/${encodeURIComponent(shopId)}`,
      { params: { size, days, page } },
    );
    return resp.json();
  }

  /**
   * Every page of getAllProductKpis. Stops at the reported last page, at an
   * empty page, or when a page repeats the previous one (i.e. the API ignored
   * `page`), and says which.
   */
  async getAllPromotionProductKpis(
    shopId: string,
    days: number,
    options: { size?: number; maxPages?: number } = {},
  ): Promise<{ rows: JsonRecord[]; pagesFetched: number; totalElements: number | null; stoppedBecause: string }> {
    const size = options.size ?? 100;
    const maxPages = options.maxPages ?? 100;
    const rows: JsonRecord[] = [];
    let previousFirst: string | undefined;
    let totalElements: number | null = null;
    for (let page = 0; page < maxPages; page++) {
      const resp = await this.getPromotionProductKpis(shopId, days, size, page);
      const content = (resp.content ?? []) as JsonRecord[];
      totalElements = typeof resp.totalElements === "number" ? resp.totalElements : totalElements;
      if (content.length === 0) return { rows, pagesFetched: page + 1, totalElements, stoppedBecause: "empty page" };
      const first = JSON.stringify(content[0]);
      if (page > 0 && first === previousFirst) {
        return { rows, pagesFetched: page + 1, totalElements, stoppedBecause: "API returned the same page again (ignores page)" };
      }
      previousFirst = first;
      rows.push(...content);
      if (resp.last === true) return { rows, pagesFetched: page + 1, totalElements, stoppedBecause: "last page" };
    }
    return { rows, pagesFetched: maxPages, totalElements, stoppedBecause: `stopped at ${maxPages} pages` };
  }

  // ------------------------------------------------------------------
  // Joining campaigns (WRITE). Endpoints and payload read from the portal's
  // own code (promotion service: submitProducts -> POST
  // /api/promotions/{sid}/subscribe with {products:[{sid, price, stock,
  // promotionSlotSid}], shopSid}).
  // ------------------------------------------------------------------

  /** GET /api/promotions?status=OPEN&eligible=true&shopSid= - campaigns this shop can join now. */
  async listOpenPromotions(shopId: string): Promise<JsonRecord[]> {
    const out: JsonRecord[] = [];
    for (let page = 0; page < 20; page++) {
      const resp = await this.promotions.request("GET", "/api/promotions", {
        params: {
          sort: ["priorityRank,desc", "registrationEndDate,asc"],
          size: 50,
          page,
          status: "OPEN",
          eligible: true,
          shopSid: shopId,
          readOnly: false,
        },
      });
      const json = await resp.json();
      const content = (json.content ?? []) as JsonRecord[];
      out.push(...content);
      if (content.length === 0 || json.last !== false) break;
    }
    return out;
  }

  /** GET /api/promotion-slots/{promotionSid}?openForSubscription=true */
  async getOpenSlots(promotionSid: string): Promise<JsonRecord[]> {
    const resp = await this.promotions.request("GET", `/api/promotion-slots/${encodeURIComponent(promotionSid)}`, {
      params: { openForSubscription: true },
    });
    const json = await resp.json();
    return Array.isArray(json) ? json : (json.content ?? []);
  }

  /** GET /api/products-criteria/{shopSid}?promotionSid=&page=&size= - every product still eligible (not yet submitted). */
  async listEligibleProducts(shopId: string, promotionSid: string, maxPages = 200): Promise<JsonRecord[]> {
    const out: JsonRecord[] = [];
    let previousFirst: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const resp = await this.promotions.request("GET", `/api/products-criteria/${encodeURIComponent(shopId)}`, {
        params: { page, size: 100, promotionSid },
      });
      const json = await resp.json();
      const content = (json.content ?? []) as JsonRecord[];
      if (content.length === 0) break;
      const first = String(content[0]?.sid);
      if (page > 0 && first === previousFirst) break;
      previousFirst = first;
      out.push(...content);
      if (json.last === true) break;
    }
    return out;
  }

  /** POST /api/promotions/{promotionSid}/subscribe */
  async subscribeProducts(promotionSid: string, shopId: string, products: SubscribeItem[]): Promise<JsonRecord> {
    const resp = await this.promotions.request("POST", `/api/promotions/${encodeURIComponent(promotionSid)}/subscribe`, {
      jsonBody: { products, shopSid: shopId },
    });
    const text = await resp.text();
    return text ? JSON.parse(text) : {};
  }

  /** GET /api/promotions/subscribed/{promotionSid}?sellerSid= - total products this shop has submitted. */
  async countSubscribed(promotionSid: string, shopId: string): Promise<number | null> {
    const resp = await this.promotions.request("GET", `/api/promotions/subscribed/${encodeURIComponent(promotionSid)}`, {
      params: { sellerSid: shopId, page: 0, size: 1 },
    });
    const json = await resp.json();
    return typeof json.totalElements === "number" ? json.totalElements : null;
  }
}

/** One product-in-campaign entry, flattened: KPI names become fields. */
export interface PromotionEntry {
  sid: string;
  product: string;
  sellerSku: string;
  campaignStart: string | null;
  campaignEnd: string | null;
  itemsSold: number;
  revenue: number;
  pageViews: number;
  currency: string;
}

function kpi(row: JsonRecord, name: string): number {
  const hit = (row.kpiResponseModels ?? []).find((k: JsonRecord) => k.kpiName === name);
  const n = Number(hit?.kpiValue);
  return Number.isFinite(n) ? n : 0;
}

export function toPromotionEntry(row: JsonRecord): PromotionEntry {
  return {
    sid: String(row.sid ?? ""),
    product: String(row.productName ?? "").trim(),
    sellerSku: String(row.sellerSku ?? ""),
    campaignStart: row.periodModel?.startDate ?? null,
    campaignEnd: row.periodModel?.endDate ?? null,
    itemsSold: kpi(row, "gross_items_campaign"),
    revenue: kpi(row, "gmv_campaign"),
    pageViews: kpi(row, "pv_campaign"),
    currency: String(row.currency ?? "?"),
  };
}

/**
 * Totals, per campaign window and per product. The API repeats some
 * product/campaign pairs (same sales, page views differing); those are
 * counted once, keeping the larger page-view count.
 */
export function summarisePromotions(rows: JsonRecord[], top = 25) {
  const byKey = new Map<string, PromotionEntry>();
  for (const e of rows.map(toPromotionEntry)) {
    const key = [e.sid, e.campaignStart, e.campaignEnd, e.itemsSold, e.revenue].join("|");
    const prev = byKey.get(key);
    if (!prev || e.pageViews > prev.pageViews) byKey.set(key, e);
  }
  const entries = [...byKey.values()];
  const round = (n: number) => Math.round(n * 100) / 100;
  const sum = (list: PromotionEntry[]) => ({
    entries: list.length,
    itemsSold: round(list.reduce((s, e) => s + e.itemsSold, 0)),
    revenue: round(list.reduce((s, e) => s + e.revenue, 0)),
    pageViews: list.reduce((s, e) => s + e.pageViews, 0),
  });
  const group = (keyOf: (e: PromotionEntry) => string) => {
    const m = new Map<string, PromotionEntry[]>();
    for (const e of entries) m.set(keyOf(e), [...(m.get(keyOf(e)) ?? []), e]);
    return m;
  };
  const campaigns = [...group((e) => `${(e.campaignStart ?? "?").slice(0, 10)} to ${(e.campaignEnd ?? "?").slice(0, 10)}`)]
    .map(([window, list]) => ({ window, ...sum(list), productsWithSales: list.filter((e) => e.itemsSold > 0).length }))
    .sort((a, b) => (a.window < b.window ? 1 : -1));
  const products = [...group((e) => e.sid || e.sellerSku)]
    .map(([, list]) => ({ product: list[0]!.product, sellerSku: list[0]!.sellerSku, campaigns: list.length, ...sum(list) }))
    .sort((a, b) => b.revenue - a.revenue || b.itemsSold - a.itemsSold || b.pageViews - a.pageViews);
  return {
    currency: entries[0]?.currency ?? null,
    duplicatesRemoved: rows.length - entries.length,
    totals: { ...sum(entries), products: products.length, productsWithSales: products.filter((p) => p.itemsSold > 0).length },
    campaigns,
    topProducts: products.slice(0, top),
    noSalesWithMostViews: products.filter((p) => p.itemsSold === 0).sort((a, b) => b.pageViews - a.pageViews).slice(0, 10),
  };
}

export interface SubscribeItem {
  sid: string;
  price: number;
  stock: number;
  promotionSlotSid: string;
}

/**
 * The price the product sells at right now: its sale price if one is running
 * (no dates, or now within them) and lower than the regular price, else the
 * regular price. Jumia requires a promo price below this "current price".
 */
export function currentPrice(p: JsonRecord, now: number = Date.now()): number {
  const bc = p.businessClients?.[0] ?? {};
  const regular = Number(bc.price ?? p.price);
  const sale = Number(bc.salePrice ?? p.salePrice);
  const start = Date.parse(String(bc.salePriceStartAt ?? p.salePriceStartAt ?? ""));
  const end = Date.parse(String(bc.salePriceEndAt ?? p.salePriceEndAt ?? ""));
  const running = (Number.isNaN(start) || start <= now) && (Number.isNaN(end) || now <= end);
  return Number.isFinite(sale) && sale > 0 && running && (!Number.isFinite(regular) || sale < regular) ? sale : regular;
}

/** The campaign's minimum available stock (eligibility criterion), default 1. */
export function minStockOf(promotion: JsonRecord): number {
  for (const block of promotion.promotionEligibilityCriteria ?? []) {
    for (const c of block.criterias ?? []) {
      if (c.name === "available_stock") {
        const n = Number(c.values?.[0]);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  }
  return 1;
}

/**
 * The products to submit for one campaign at `discountPercent` off, the way the
 * portal's "Store discount" does it: current stock as promo stock, only items
 * with enough stock, promo price = current price (sale price if one is
 * running) minus the discount, rounded down to whole currency units (so the
 * discount is never less than asked). Products the discount would push below
 * their minimum selling price are skipped, not discounted less.
 */
export function buildSubscription(
  products: JsonRecord[],
  options: { discountPercent: number; slotSid: string; minStock: number },
): { items: SubscribeItem[]; skipped: Array<{ sellerSku: string; reason: string }> } {
  const items: SubscribeItem[] = [];
  const skipped: Array<{ sellerSku: string; reason: string }> = [];
  for (const p of products) {
    const sku = String(p.sellerSku ?? p.sid);
    const price = currentPrice(p);
    const stock = Number(p.stock);
    const minimum = Number(p.businessClients?.[0]?.minimumSellingPrice);
    if (!Number.isFinite(stock) || stock < options.minStock) {
      skipped.push({ sellerSku: sku, reason: `stock ${p.stock ?? "unknown"} below ${options.minStock}` });
      continue;
    }
    if (!Number.isFinite(price) || price <= 0) {
      skipped.push({ sellerSku: sku, reason: "no price" });
      continue;
    }
    const promo = Math.floor(price * (1 - options.discountPercent / 100));
    if (Number.isFinite(minimum) && minimum > 0 && promo < minimum) {
      skipped.push({ sellerSku: sku, reason: `promo price ${promo} below minimum selling price ${minimum}` });
      continue;
    }
    items.push({ sid: String(p.sid), price: promo, stock, promotionSlotSid: options.slotSid });
  }
  return { items, skipped };
}
