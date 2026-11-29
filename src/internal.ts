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
    const common = { rateLimitRps: 2, rateLimitRpm: 60, maxRetries: 1, fetchFn: options.fetchFn };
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

  /** GET /api/productPromotionKpi/getAllProductKpis/{shopId}?size=&days= */
  async getPromotionProductKpis(shopId: string, days: number, size: number): Promise<JsonRecord> {
    const resp = await this.promotions.request(
      "GET",
      `/api/productPromotionKpi/getAllProductKpis/${encodeURIComponent(shopId)}`,
      { params: { size, days } },
    );
    return resp.json();
  }
}
