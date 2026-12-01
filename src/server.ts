/**
 * MCP server exposing Jumia Vendor Center's GPM (catalog) and GOP (orders)
 * APIs as tools.
 *
 * Run with:  node src/server.ts
 * (or point an MCP client - Claude Desktop, Claude Code, etc - at this
 * module; see docs/DEVELOPMENT.md for the client config snippet.)
 *
 * Tool naming maps directly to the requirements this was built for:
 *   1. find_outdated_products      - flag stale/rejected/dead listings (heuristic, read-only)
 *   2. deactivate_products         - the closest thing to "remove" a product (see NOTE below)
 *   3. update_products             - update the mutable subset of product fields
 *   4. create_products             - create new products, incl. images, price, stock, attributes
 *   5. sync_products               - diff a desired catalog state against the live one and push only what changed
 *   6. find_duplicate_products     - flag likely-duplicate listings (heuristic, read-only, no auto-merge)
 *   7. list_orders / get_order_items / cancel_order_items  - order management
 *   8. print_shipping_labels (+ pack/ready-to-ship/shipment-providers)   - fulfillment
 *   + everything else discovered while building this: shops, brands, categories,
 *     attributes, stock, consignment (warehouse inbound), payouts, feed status polling.
 *   + list_accounts / orders_report / returns_report / pending_shipments - several
 *     Vendor Center accounts at once, with server-side summaries (see accounts.ts, reports.ts)
 *
 * IMPORTANT / read before wiring this into anything automated:
 *
 *   * Several accounts can be configured. Every tool then needs an explicit
 *     `account` - there is no default, so nothing lands on the wrong shop -
 *     and only the read-only report tools accept "all". See registerTool().
 *
 *   * There is NO delete endpoint for products in the published API. `status`
 *     can only be set to ACTIVE or INACTIVE by a seller; DELETED is a
 *     read-only value Jumia's own catalog ops can set. `deactivate_products`
 *     is therefore a deactivation, not a deletion - the listing still
 *     exists, just hidden/unsellable. Say so to anyone who asks this server
 *     to "delete" or "remove" a product.
 *
 *   * There is NO merge endpoint. `find_duplicate_products` only reports
 *     candidate clusters (by GTIN match, or by brand+category+images+fuzzy
 *     name) with a suggested canonical listing. Resolving a real duplicate
 *     (moving reviews/ranking/stock history to one SID) is a Jumia catalog
 *     ops action outside this API's surface - what this tool can do is help
 *     you decide which of the two to deactivate.
 *
 *   * Every write tool logs to a local JSONL audit file (see config.ts /
 *     audit.ts) before returning - useful given how much of this is
 *     effectively irreversible from the seller side.
 *
 *   * Before calling create_products for a real-world branded product,
 *     SEARCH for the manufacturer's actual spec sheet, description copy,
 *     and product image URLs rather than inventing content - a fabricated
 *     spec risks a QC rejection or a listing that doesn't match what ships.
 *
 *   * deactivate_products / update_stock / update_price need the
 *     *variation* id (variations[].id from list_products), NOT the
 *     top-level product-set id - passing the product-set id fails with
 *     "Product by Sid [...] not found." find_outdated_products rows already
 *     carry the right one as variation_id.
 *
 *   * create_products' parentSku is REQUIRED even for a standalone product
 *     with no variants, despite the published schema marking it optional -
 *     set it equal to sellerSku for a non-variant listing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";

import {
  type AccountContext,
  AccountRegistry,
  assertShopInAccount,
  cachedShops,
  runForAccounts,
} from "./accounts.ts";
import { AuditLog } from "./audit.ts";
import { TokenManager } from "./auth.ts";
import { CatalogCache } from "./catalogCache.ts";
import { VendorApiClient } from "./client.ts";
import { discoverAccounts, loadAccountSettings } from "./config.ts";
import { ALL_ACCOUNTS, readCredentials } from "./credentials.ts";
import * as heuristics from "./heuristics.ts";
import type { JsonRecord } from "./heuristics.ts";
import { VendorApiHttp } from "./http.ts";
import * as payouts from "./payouts.ts";
import * as reports from "./reports.ts";
import * as workflows from "./workflows.ts";

/** Single source of truth is plugin.json; scripts/release-check.ts keeps package.json in step with it. */
const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export const server = new McpServer(
  { name: "jumia-vendor-center", version: VERSION },
  {
    instructions: [
      "Tools for Jumia Vendor Center (GPM catalog + GOP order APIs).",
      "",
      "SETUP: call list_accounts first. Pass `account` to every tool when multiple accounts exist.",
      "",
      "EFFICIENCY — use the right tool for the job:",
      "- Morning overview → daily_briefing (one call, replaces 4-tool chain)",
      "- Stock health → restock_check (one call: out-of-stock, low-stock with burn rate, return hotspots)",
      "- Can I fulfill orders? → stock_coverage (one call: per-SKU shortfall)",
      "- Catalog cleanup → catalog_audit (one call: dead listings, duplicates, quality, pricing)",
      "- Order summary → orders_report (server-side aggregated), NOT paginated list_orders",
      "- Returns/failures → returns_report, NOT list_orders + get_order_items per order",
      "- Fulfillment queue → pending_shipments (toPack/readyToShip with aging)",
      "- Items for delivery today/tomorrow → pending_shipments + returns_report: show To Pack and Ready to Ship tables with columns (order, product, region, waiting, payment, Source). Source = 'Reuse' if exact product+color match in undamaged returns, 'Buy' if not. Then list reusable (undamaged) returns to pick up and damaged returns separately. Also part of daily-briefing.",
      "- Payouts → payout_report (paid/unpaid totals, weekly statements)",
      "- Report tools accept account=\"all\" for cross-account summaries.",
      "- list_products and list_orders default to summary=true (compact output).",
      "",
      "API LIMITATIONS (read before using write tools):",
      "- No delete endpoint — deactivate_products sets INACTIVE, listing still exists.",
      "- No merge endpoint — find_duplicate_products only reports candidates.",
      "- Write tools need variation_id (variations[].id), NOT the product-set id.",
      "- create_products: parentSku is REQUIRED even for standalone products (set = sellerSku).",
      "- All writes are async feeds — poll with get_feed_status.",
      "- All writes are logged to a local audit file.",
      "",
      "Read the 'workflows' resource for detailed step-by-step operational workflows.",
    ].join("\n"),
  },
);

// ======================================================================
// Resources — docs any MCP client can read on demand
// ======================================================================

const WORKFLOWS_PATH = new URL("../docs/WORKFLOWS.md", import.meta.url);

server.registerResource(
  "workflows",
  "docs://workflows",
  { description: "8 operational workflows: restock, returns, daily/weekly reports, payouts, fulfillment, stock coverage, product management, catalog audit" },
  async (uri) => ({
    contents: [{ uri: uri.href, text: readFileSync(WORKFLOWS_PATH, "utf8"), mimeType: "text/markdown" }],
  }),
);

server.registerResource(
  "api-reference",
  "docs://api-reference",
  { description: "API limitations, write-tool caveats, and field reference for Jumia Vendor Center" },
  async (uri) => ({
    contents: [{
      uri: uri.href,
      text: [
        "# Jumia Vendor Center API Reference",
        "",
        "## Write tool caveats",
        "- No delete endpoint — `deactivate_products` sets INACTIVE, listing still exists.",
        "- No merge endpoint — `find_duplicate_products` only reports candidates.",
        "- All write tools are async feeds — poll with `get_feed_status` until COMPLETED/FAILED.",
        "- Write tools need the **variation** id (`variations[].id` from `list_products`), NOT the product-set id.",
        "- `create_products`: `parentSku` is REQUIRED even for standalone products — set it equal to `sellerSku`.",
        "- Text fields are checked against a content blacklist before the API is called.",
        "- All writes are logged to a local JSONL audit file.",
        "",
        "## Product structure (3 levels)",
        "- **Product set**: top-level record (name, brand, category, images). Has an `id` (product-set id).",
        "- **Variation**: size/color variant under a product set. Has its own `id` (variation_id = productSid). This is what write tools need.",
        "- **Business client**: a country-level offering under a variation (status, QC, price). Has a `code` (e.g. `jumia-ke`).",
        "",
        "## Field mutability after creation",
        "- **Changeable**: price (`update_price`), stock (`update_stock`), status (active/inactive), simple attributes, brand, GTIN, variation name.",
        "- **NOT changeable via API**: main image, main category, parent SKU. These require Jumia catalog ops.",
        "",
        "## Order statuses",
        "- PENDING → READY_TO_SHIP → SHIPPED → DELIVERED",
        "- PENDING → CANCELED (by seller via `cancel_order_items`)",
        "- SHIPPED → FAILED (delivery failure) → RETURNED",
        "",
        "## Rate limits",
        "- 4 requests/second, 200 requests/minute (enforced server-side by the MCP).",
        "- Catalog scans of 2000+ products take multiple pages — use `cached: true` options when available.",
      ].join("\n"),
      mimeType: "text/markdown",
    }],
  }),
);

// ======================================================================
// Prompts — template prompts any MCP client can invoke
// ======================================================================

server.registerPrompt(
  "daily-briefing",
  { description: "Morning operational briefing" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run daily_briefing, pending_shipments, and returns_report (last_7_days). Present as sections: NEW ORDERS (today vs yesterday) | ITEMS FOR TODAY/TOMORROW — TO PACK table and READY TO SHIP table, each with columns: order, product, region, waiting, payment, Source. The Source column cross-references each item against undamaged returns: 'Reuse' if an exact product+color match exists, 'Buy' if not (note near-matches). | REUSABLE RETURNS (undamaged items to pick up) | NOT REUSABLE (damaged) | DELIVERED | STOCK ALERTS | PAYOUTS | ACTION ITEMS (ranked by urgency).",
      },
    }],
  }),
);

server.registerPrompt(
  "restock-check",
  { description: "What products need restocking" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run restock_check. Present: OUT OF STOCK (urgent, list all) | LOW STOCK (with days-until-zero) | RETURN HOTSPOTS (products with high return rates). End with a BUY LIST sorted by urgency.",
      },
    }],
  }),
);

server.registerPrompt(
  "returns-analysis",
  { description: "Returns and failed deliveries with blame assignment" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run returns_report for last_week. Categorize each return by blame: COURIER (damaged in transit, late), CUSTOMER (refused, changed mind), SELLER (wrong item, QC), JUMIA (warehouse). Show: blame | count | amount | claimable? Total the claimable amount (courier + Jumia fault). Flag any product with 3+ returns.",
      },
    }],
  }),
);

server.registerPrompt(
  "fulfillment-pipeline",
  { description: "Orders at each fulfillment stage with aging" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run pending_shipments and returns_report (last_7_days). Show: TO PACK table (order, product, region, waiting, payment, Source) | READY TO SHIP table (same columns). The Source column cross-references each item against undamaged returns: 'Reuse' if an exact product+color match exists, 'Buy' if not (note near-matches like same product different color). Then: REUSABLE RETURNS (undamaged items to pick up from Jumia) | NOT REUSABLE (damaged/content mismatch). Ask if I want to pack the pending orders.",
      },
    }],
  }),
);

server.registerPrompt(
  "payout-check",
  { description: "How much Jumia owes you" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run payout_report for last 90 days. Show: PAID (total, by week) | UNPAID (total, oldest date) | breakdown (revenue, shipping, commissions, refunds, fees). Then run orders_report for the same period to compare delivered value vs payouts — flag if gap > 5%.",
      },
    }],
  }),
);

server.registerPrompt(
  "stock-coverage",
  { description: "Can current stock fulfill pending orders" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run stock_coverage. Show per-SKU: Needed | In Stock | Shortfall. For uncovered SKUs, list the specific orders that can't be fulfilled (oldest first). Suggest: PACK (what's fulfillable), CANCEL (no stock, oldest SLA), RESTOCK (emergency buy list).",
      },
    }],
  }),
);

server.registerPrompt(
  "catalog-audit",
  { description: "Full catalog health scan" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run catalog_audit. Present by priority: DEACTIVATE (dead/outdated listings) | MERGE (duplicates/variant fragments) | FIX (short descriptions, few images, content policy) | REPRICE (pricing issues). End with summary: X healthy | X needs attention | X duplicate clusters.",
      },
    }],
  }),
);

server.registerPrompt(
  "weekly-report",
  { description: "Weekly performance summary with trends" },
  () => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: "Run orders_report for last_week AND the week before (for trend). Run returns_report for last_week. Run payout_report. Calculate delivery rate %, return rate %, week-over-week changes. Present: ORDERS (trend) | REVENUE | RETURNS (rate + top reasons + claimable) | PAYOUTS | ACTION ITEMS.",
      },
    }],
  }),
);

// ======================================================================
// Accounts
// ======================================================================
//
// One context per configured Vendor Center account, built lazily on first
// use (not at import time - the smoke test imports this module without real
// credentials). See accounts.ts for the selection rules and config.ts for
// where accounts come from.

export const registry = new AccountRegistry(
  () => discoverAccounts(),
  async (spec): Promise<AccountContext> => {
    const settings = await loadAccountSettings(spec);
    const tokenManager = new TokenManager(settings);
    const http = new VendorApiHttp(settings.apiBaseUrl, tokenManager, {
      rateLimitRps: settings.rateLimitRps,
      rateLimitRpm: settings.rateLimitRpm,
    });
    const client = new VendorApiClient(http, new CatalogCache());
    const audit = new AuditLog(settings.auditLogPath, spec.name);
    return { name: spec.name, settings, client, audit, shops: cachedShops(() => client.getShops()) };
  },
);

/**
 * The account(s) the current tool call was resolved to, set by registerTool's
 * wrapper, plus the call's `shop_id` (if any) so getCtx() can check it.
 */
const accountScope = new AsyncLocalStorage<{ names: string[]; shopId?: string; shopChecked?: boolean }>();

/**
 * The single account the running tool call targets. The first time a call
 * asks for it, a `shop_id` argument is checked against that account's shops,
 * so nothing is ever sent for a shop under a different account. Doing it
 * here (rather than up front) keeps purely local validation - e.g. the
 * content-policy check - ahead of any network call.
 */
async function getCtx(): Promise<AccountContext> {
  const scope = accountScope.getStore();
  if (!scope || scope.names.length !== 1) {
    throw new Error("Internal error: this tool must run against exactly one account.");
  }
  const ctx = await registry.get(scope.names[0]);
  if (scope.shopId && !scope.shopChecked) {
    await assertShopInAccount(ctx, scope.shopId);
    scope.shopChecked = true;
  }
  return ctx;
}

/** Tools that change state on Vendor Center (or are audited as if they did). */
const WRITE_TOOLS = new Set([
  "deactivate_products",
  "create_products",
  "update_products",
  "update_price",
  "update_stock",
  "sync_products",
  "cancel_order_items",
  "pack_orders",
  "pack_orders_v2",
  "mark_ready_to_ship",
  "print_shipping_labels",
  "create_consignment",
  "update_consignment",
]);

/** Read-only report tools: the only ones that accept account "all" or a comma-separated list. */
const REPORT_TOOLS = new Set(["orders_report", "returns_report", "pending_shipments", "payout_report"]);

/** Pure helpers and account management - no Vendor Center account involved. */
const ACCOUNTLESS_TOOLS = new Set(["check_content_policy", "merge_variant_fragments", "list_accounts"]);

const ACCOUNT_DESCRIPTION =
  "Which configured Jumia account (see list_accounts) to use. Optional when only one account is " +
  "configured; required when there are several - there is no default.";

type ToolResult = { content: Array<{ type: "text"; text: string }> };

async function accountLabel(ctx: AccountContext): Promise<string> {
  try {
    const shops = await ctx.shops();
    const names = shops.map((s) => `${s.name}${s.businessClients?.[0]?.shortCode ? ` (${s.businessClients[0].shortCode})` : ""}`);
    return `Account: ${ctx.name}${names.length ? ` - ${names.join(", ")}` : ""}`;
  } catch {
    return `Account: ${ctx.name}`;
  }
}

/**
 * Walk a JSON Schema tree and fix portability issues the MCP Inspector flags:
 *  - `"additionalProperties": {}` → `"additionalProperties": true`
 *  - `"type": ["string","null"]`  → `{"anyOf": [{"type":"string"},{"type":"null"}]}`
 */
function fixSchemaPortability(schema: unknown): unknown {
  if (schema === null || schema === undefined || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(fixSchemaPortability);

  const obj = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    if (key === "additionalProperties" && typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0) {
      out[key] = true;
    } else if (key === "type" && Array.isArray(value)) {
      out.anyOf = value.map((t: unknown) => ({ type: t }));
    } else {
      out[key] = fixSchemaPortability(value);
    }
  }
  return out;
}

/**
 * Registers a tool with the account plumbing every tool needs:
 *   - adds an optional `account` argument to its schema (except ACCOUNTLESS_TOOLS);
 *   - resolves it (accounts.ts rules: required when several accounts exist,
 *     "all"/lists only for REPORT_TOOLS) and runs the handler in that scope;
 *   - for single-account tools, rejects a `shop_id` that belongs to another account;
 *   - prefixes the result with the account and shop name for write tools, and
 *     for every tool once more than one account is configured.
 */
function registerTool<S extends z.ZodRawShape>(
  name: string,
  config: { description: string; inputSchema: z.ZodObject<S> },
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>,
): void {
  if (ACCOUNTLESS_TOOLS.has(name)) {
    server.registerTool(name, config, handler as never);
    return;
  }
  const isReport = REPORT_TOOLS.has(name);
  const description =
    config.description +
    (isReport
      ? `\n\n\`account\`: one account, a comma-separated list, or "${ALL_ACCOUNTS}" for every configured account.`
      : "\n\n`account`: " + ACCOUNT_DESCRIPTION);
  const inputSchema = config.inputSchema.extend({ account: z.string().optional().describe(ACCOUNT_DESCRIPTION) });

  server.registerTool(name, { description, inputSchema }, (async (rawArgs: Record<string, unknown>) => {
    const { account, ...args } = rawArgs;
    const names = await registry.resolve(typeof account === "string" ? account : undefined, { allowMultiple: isReport });
    const shopId = !isReport && typeof args.shop_id === "string" && args.shop_id ? args.shop_id : undefined;
    return accountScope.run({ names, shopId }, async () => {
      if (isReport) return handler(args as z.infer<z.ZodObject<S>>);

      const result = await handler(args as z.infer<z.ZodObject<S>>);
      const several = (await registry.specs()).length > 1;
      if (several || WRITE_TOOLS.has(name)) {
        const ctx = await registry.get(names[0]);
        return { ...result, content: [{ type: "text" as const, text: await accountLabel(ctx) }, ...result.content] };
      }
      return result;
    });
  }) as never);
}

function jsonResult(value: unknown): ToolResult {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/**
 * Pulls the text fields Jumia's content-policy validator actually looks at
 * out of a loosely-typed create/update-products payload item, for
 * heuristics.scanContentPolicy(). Deliberately permissive about shape since
 * callers build this payload freehand (see create_products' schema).
 */
function extractTextFields(product: JsonRecord): Record<string, string | undefined> {
  const fields: Record<string, string | undefined> = {
    name: typeof product.name === "string" ? product.name : product.name?.value,
    description: typeof product.description === "string" ? product.description : product.description?.value,
  };
  for (const attr of product.attributes ?? []) {
    if (attr?.name && typeof attr.value === "string") fields[attr.name] = attr.value;
  }
  return fields;
}

/**
 * Blocks a create/update call locally, before it ever reaches the API, if
 * any product's text contains a phrase already confirmed to trip Jumia's
 * word blacklist - see heuristics.KNOWN_CONTENT_BLACKLIST's docstring for
 * why this is a known-issues list, not a guarantee. Saves the round-trip for
 * an error we've already seen live; anything not on the list still only
 * surfaces from the real API response, same as before this check existed.
 */
function assertContentPolicy(products: JsonRecord[]): void {
  const perProduct = products.map((p) => ({
    sellerSku: p.sellerSku,
    issues: heuristics.scanContentPolicy(extractTextFields(p)),
  }));
  const withIssues = perProduct.filter((p) => p.issues.length > 0);
  if (withIssues.length === 0) return;
  const detail = withIssues
    .map((p) => `  ${JSON.stringify(p.sellerSku)}: ${p.issues.map((i) => `${i.field}="${i.phrase}"`).join(", ")}`)
    .join("\n");
  throw new Error(
    "Blocked before calling the API: text matches a phrase already confirmed on Jumia's word blacklist " +
      `(see heuristics.KNOWN_CONTENT_BLACKLIST). Reword the flagged field(s) and retry:\n${detail}`,
  );
}

/**
 * Wraps a write tool's client call: logs both success and failure to the
 * audit log, invalidates the catalog scan cache on success (a cached scan
 * served right after a write must never show pre-write state), then
 * re-throws on failure.
 */
async function withAudit<T>(client: VendorApiClient, audit: AuditLog, action: string, request: unknown, fn: () => Promise<T>): Promise<T> {
  try {
    const result = await fn();
    client.invalidateCache();
    await audit.record(action, request, result, true);
    return result;
  } catch (e) {
    await audit.record(action, request, null, false, (e as Error).message);
    throw e;
  }
}

// ======================================================================
// Reference data
// ======================================================================

registerTool(
  "list_shops",
  { description: "List every shop under the authenticated Vendor Center account.", inputSchema: z.object({}) },
  async () => {
    const { client } = await getCtx();
    return jsonResult(await client.getShops());
  },
);

registerTool(
  "list_brands",
  {
    description: "List brand codes/names known to the catalog (paginated).",
    inputSchema: z.object({ page: z.number().int().optional() }),
  },
  async ({ page }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getBrands(page));
  },
);

registerTool(
  "list_categories",
  {
    description:
      "List categories. Each category includes `attributeSet.sid`, which you need before create_products/" +
      "update_products for a product in that category - pass it to get_attribute_set to see required/" +
      "optional attributes and their allowed values.",
    inputSchema: z.object({
      page: z.number().int().optional(),
      size: z.number().int().optional(),
      attribute_set_name: z.string().optional(),
    }),
  },
  async ({ page, size, attribute_set_name }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getCategories({ page, size, attributeSetName: attribute_set_name }));
  },
);

registerTool(
  "get_attribute_set",
  {
    description:
      "List the attributes (required or not, allowed values/options, validation rules) for a category's " +
      "attribute set. Get `attribute_set_id` from list_categories()'s attributeSet.sid field.",
    inputSchema: z.object({ attribute_set_id: z.string() }),
  },
  async ({ attribute_set_id }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getAttributes(attribute_set_id));
  },
);

// ======================================================================
// 1. Find outdated products
// ======================================================================

registerTool(
  "find_outdated_products",
  {
    description:
      "Scan the catalog for products that look outdated: QC-rejected and never fixed, ACTIVE with zero " +
      "stock for a long time, or ACTIVE and untouched for a very long time. This is a HEURISTIC - the " +
      "Vendor Center API has no \"outdated\" concept - so treat the result as a review list, not an " +
      "automatic deletion queue. Nothing is changed by calling this; pair it with deactivate_products() " +
      "after a human (or you, deliberately) has looked at the list.\n\n" +
      "Returns {scanned, flagged: [{listing, reasons}], truncated}. Each `listing` is a flattened " +
      "(variation, businessClient) row that already carries `variation_id` (== productSid), `seller_sku` " +
      "and `business_client_code` - i.e. exactly what deactivate_products needs, with no extra lookup required.",
    inputSchema: z.object({
      status: z.string().nullable().optional().default("ACTIVE"),
      qc_status: z.string().optional(),
      shop_id: z.string().optional(),
      category_code: z.string().optional(),
      max_products_scanned: z.number().int().default(2000),
      qc_rejected_grace_days: z.number().int().default(14),
      zero_stock_grace_days: z.number().int().default(30),
      stale_active_grace_days: z.number().int().default(180),
    }),
  },
  async ({
    status,
    qc_status,
    shop_id,
    category_code,
    max_products_scanned,
    qc_rejected_grace_days,
    zero_stock_grace_days,
    stale_active_grace_days,
  }) => {
    const { client } = await getCtx();

    const products: JsonRecord[] = [];
    for await (const p of client.iterAllProducts({
      status: status ?? undefined,
      qcStatus: qc_status,
      shopId: shop_id,
      categoryCode: category_code,
      cached: true,
    })) {
      products.push(p);
      if (products.length >= max_products_scanned) break;
    }
    const truncated = products.length >= max_products_scanned;

    const variationIds = products.flatMap((product) => (product.variations ?? []).map((v: JsonRecord) => v.id)).filter(Boolean);
    const stockByVariationId: Record<string, number> = {};
    const CHUNK = 100;
    for (let i = 0; i < variationIds.length; i += CHUNK) {
      const chunk = variationIds.slice(i, i + CHUNK);
      const page = await client.getStock({ productSids: chunk, size: chunk.length || 1 });
      for (const item of page.products ?? []) {
        if (item.id !== undefined && item.globalStock !== undefined) {
          stockByVariationId[item.id] = item.globalStock;
        }
      }
    }

    const flagged = heuristics.findOutdatedProducts(products, {
      stockByVariationId,
      qcRejectedGraceDays: qc_rejected_grace_days,
      zeroStockGraceDays: zero_stock_grace_days,
      staleActiveGraceDays: stale_active_grace_days,
    });

    return jsonResult({
      scanned: products.length,
      truncated,
      flagged: flagged.map((f) => ({ listing: f.listing, reasons: f.reasons })),
    });
  },
);

// ======================================================================
// 2. "Remove" (deactivate) products
// ======================================================================

const deactivateProductItem = z.object({
  id: z.string(),
  sellerSku: z.string(),
  business_client_codes: z.array(z.string()).optional(),
  business_client_code: z.string().optional(),
});

registerTool(
  "deactivate_products",
  {
    description:
      'The closest thing to "removing" a product from Jumia: zeroes stock, then sets status to INACTIVE per ' +
      "business client. THIS DOES NOT DELETE THE LISTING - there is no delete endpoint in the published " +
      "API; INACTIVE just makes it unsellable/hidden. If you actually need a listing permanently gone, " +
      "that's a request to your Jumia account manager, not something this tool (or any seller-facing API " +
      "call) can do.\n\n" +
      "Automatically zeroes stock first: a listing that goes INACTIVE with nonzero stock still recorded " +
      "looks like a bug to anyone reading the catalog later, and this was a manually-repeated two-step " +
      "policy (update_stock then deactivate_products) often enough that it belongs in one call.\n\n" +
      '`products`: [{"id": "<productSid, i.e. variation_id>", "sellerSku": "...", ' +
      '"business_client_codes": ["jumia-ng", ...]}] (accepts a singular "business_client_code" string too, ' +
      "for convenience when acting on one find_outdated_products listing at a time - those rows already " +
      'have "variation_id"/"seller_sku"/"business_client_code" under exactly those names, just rename ' +
      "variation_id -> id).\n\nReturns {stockFeedId, statusFeedId} - both are independent async feeds (same " +
      "as every other write tool here), so poll each with get_feed_status rather than assuming completion. " +
      "Logs both steps to the local audit log before returning.",
    inputSchema: z.object({ products: z.array(deactivateProductItem) }),
  },
  async ({ products }) => {
    const { client, audit } = await getCtx();
    const codesByProduct = products.map((p) => {
      const codes = p.business_client_codes ?? (p.business_client_code ? [p.business_client_code] : undefined);
      if (!codes) {
        throw new Error(
          `products entry for sellerSku=${JSON.stringify(p.sellerSku)} is missing business_client_codes ` +
            "(or business_client_code) - fetch the product (find_outdated_products or list_products) to " +
            "see which business clients it's live on before deactivating, rather than guessing.",
        );
      }
      return { ...p, codes };
    });

    const stockPayload = codesByProduct.map((p) => ({ id: p.id, sellerSku: p.sellerSku, stock: 0 }));
    const statusPayload = codesByProduct.map((p) => ({
      id: p.id,
      sellerSku: p.sellerSku,
      businessClients: p.codes.map((c) => ({ businessClientCode: c, status: "INACTIVE" })),
    }));

    const stockResult = await withAudit(client, audit, "deactivate_products.zero_stock", stockPayload, () =>
      client.updateStock(stockPayload),
    );
    const statusResult = await withAudit(client, audit, "deactivate_products.set_inactive", statusPayload, () =>
      client.updateStatus(statusPayload),
    );

    return jsonResult({ stockFeedId: (stockResult as JsonRecord).feedId, statusFeedId: (statusResult as JsonRecord).feedId });
  },
);

// ======================================================================
// 3 & 4. Create / update products
// ======================================================================

registerTool(
  "create_products",
  {
    description:
      "Create new products (async feed). Poll the returned feedId with get_feed_status() until status is " +
      "COMPLETED, then call it again (or list_products by sellerSku) to learn each product's real " +
      "productSid and QC status - both are required before you can update stock, price or status on a " +
      "newly-created product.\n\n" +
      "Each item in `products` (per the published schema):\n" +
      '  name: {"value": "...", "translations": [{"language": "en", "value": "..."}]}\n' +
      '  description: {"value": "...", "translations": [...]}\n' +
      "  sellerSku: str (required, your own unique SKU)\n" +
      "  parentSku: str (REQUIRED, despite the published schema marking it optional - confirmed live: " +
      "omitting it on a standalone, non-variant product fails with \"Required field [Product.ParentSKU] " +
      "is missing or null.\" For a single listing with no size/color variants, just set this equal to " +
      "sellerSku. Only set it to something else when you actually want to group size/color variants " +
      "together - every product sharing a parentSku must then pass the SAME images.)\n" +
      "  variation: str (required if parentSku groups variants; for a standalone product, set it equal " +
      "to sellerSku/name too)\n" +
      '  brand: {"code": ..., "name": "..."}\n' +
      '  category: {"code": ..., "name": "..."}   (from list_categories)\n' +
      '  images: [{"url": "https://...", "primary": true}, ...]   (>= 1 primary required)\n' +
      '  price: {"currency": "NGN", "value": 12000, "salePrice": {"value": 9000, "startAt": ' +
      '"2026-09-10", "endAt": "2026-09-20"}}\n' +
      "  stock: 50\n" +
      '  attributes: [{"name": "color", "value": "Black"}, ...]   (from get_attribute_set - call it ' +
      "first to see which attributes this category marks mandatory, e.g. product_weight/" +
      "short_description are required for AC Chargers)\n" +
      '  businessClients: [{"businessClientCode": "jumia-ng", "price": {...}}, ...]   (needed for a ' +
      "global/multi-country seller selling in local currency)\n\n" +
      "Before calling this for a real-world branded product, SEARCH for the manufacturer's actual spec " +
      "sheet, description copy, and product image URLs (their regional store site) rather than inventing " +
      "name/description/spec/image content - Jumia's own content guidelines expect accurate listings, and " +
      "a fabricated spec (wrong wattage, invented weight, wrong included accessories) risks a QC " +
      "rejection or a listing that doesn't match what ships. If the manufacturer's site blocks a plain " +
      "fetch (403), a real browser session (e.g. claude-in-chrome) often gets through where a headless " +
      "fetch doesn't. Only fields you truly cannot find published anywhere (e.g. shipping weight) should " +
      "be flagged to the user as an unverified estimate rather than silently guessed.\n\n" +
      "Cap ~1000 products per call - this tool does not auto-chunk larger lists for you (chunk them " +
      "yourself and call this repeatedly, tracking each feedId, so a failure in batch 6 doesn't force " +
      "you to redo 1-5).\n\n" +
      "Text fields are checked against heuristics.KNOWN_CONTENT_BLACKLIST before this ever calls the API - " +
      "a match throws locally with the offending sellerSku/field so you can reword and retry without " +
      "wasting a round-trip. That list is only what's been confirmed live so far (not exhaustive); a clean " +
      "check here doesn't guarantee Jumia's own validator will pass it.",
    inputSchema: z.object({ shop_id: z.string(), products: z.array(z.record(z.string(), z.unknown())) }),
  },
  async ({ shop_id, products }) => {
    assertContentPolicy(products as JsonRecord[]);
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "create_products", { shopId: shop_id, count: products.length }, () =>
      client.createProducts(shop_id, products),
    );
    return jsonResult(result);
  },
);

registerTool(
  "update_products",
  {
    description:
      "Update the MUTABLE subset of product fields (async feed): additional category, brand, config " +
      "attributes, GTIN barcode, simple attributes, variation. This CANNOT change the main image, main " +
      "category, parent SKU, price, or initial stock - use update_price / update_stock for price and " +
      "stock, and be aware main image/category/parent SKU aren't changeable via this API at all once a " +
      "product is created.\n\nEach item needs the product's `id` (productSid) plus whichever fields " +
      "you're changing.\n\nText fields are checked against heuristics.KNOWN_CONTENT_BLACKLIST before this " +
      "calls the API - see create_products' description for why.",
    inputSchema: z.object({ products: z.array(z.record(z.string(), z.unknown())) }),
  },
  async ({ products }) => {
    const { client, audit } = await getCtx();
    assertContentPolicy(products as JsonRecord[]);
    const result = await withAudit(client, audit, "update_products", { count: products.length }, () => client.updateProducts(products));
    return jsonResult(result);
  },
);

registerTool(
  "update_price",
  {
    description:
      'Update price (async feed). Each item: {"sellerSku", "id", "category", "price": {"currency", ' +
      '"value", "salePrice": {"value","startAt","endAt"}}, "businessClients": [...]}. To clear a sale ' +
      "price, send salePrice's value/startAt/endAt as null rather than omitting salePrice entirely.",
    inputSchema: z.object({ products: z.array(z.record(z.string(), z.unknown())) }),
  },
  async ({ products }) => {
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "update_price", { count: products.length }, () => client.updatePrice(products));
    return jsonResult(result);
  },
);

registerTool(
  "update_stock",
  {
    description: 'Update stock (async feed). Each item: {"sellerSku", "id", "stock"}.',
    inputSchema: z.object({ products: z.array(z.record(z.string(), z.unknown())) }),
  },
  async ({ products }) => {
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "update_stock", { count: products.length }, () => client.updateStock(products));
    return jsonResult(result);
  },
);

registerTool(
  "get_feed_status",
  {
    description:
      "Poll an async feed (returned by create_products/update_products/update_price/update_stock/" +
      "deactivate_products) until status is COMPLETED or FAILED. For a PRODUCT_CREATION feed, this is " +
      "also where you get each new product's productSid and QC status.",
    inputSchema: z.object({ feed_id: z.string() }),
  },
  async ({ feed_id }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getFeed(feed_id));
  },
);

// ======================================================================
// 5. Keep products up to date (diff + push)
// ======================================================================

registerTool(
  "sync_products",
  {
    description:
      "Reconcile your source of truth (an ERP export, a spreadsheet you've already parsed to JSON, etc) " +
      "against what's live on Jumia right now, and push only the fields that actually changed - instead " +
      "of you hand-writing separate create/update/price/stock calls.\n\n" +
      '`desired`: [{"sellerSku": "...", "price": 12000, "currency": "NGN", "stock": 50, "status": ' +
      '"ACTIVE"}, ...] (extend with brand/category/attributes if you also want update_products diffing - ' +
      "this baseline covers the highest-churn fields: price, stock, status.)\n\n" +
      "Looks up each sellerSku via list_products, diffs against `desired`, and by default (dry_run=true) " +
      "returns the planned actions WITHOUT calling anything - review the plan first. Set dry_run=false to " +
      "actually submit the price/stock/status feeds (batched, respecting the documented ~1000-item-per-" +
      "feed cap) and get back the resulting feedIds.\n\n" +
      "Returns {matched, not_found: [sellerSku...], plan: {price: [...], stock: [...], status: [...]}, " +
      "feed_ids: {...} (only when dry_run=false)}.",
    inputSchema: z.object({
      desired: z.array(z.record(z.string(), z.unknown())),
      shop_id: z.string().optional(),
      dry_run: z.boolean().default(true),
    }),
  },
  async ({ desired, shop_id, dry_run }) => {
    const { client, audit } = await getCtx();

    const bySku = new Map<string, JsonRecord>();
    for (const item of desired) {
      const sku = item.sellerSku;
      if (typeof sku !== "string" || !sku) {
        throw new Error(`desired entry missing sellerSku: ${JSON.stringify(item)}`);
      }
      bySku.set(sku, item);
    }

    // getProducts' response is a 3-level nest (product set -> variations ->
    // businessClients; see heuristics.ts's module docstring for the full
    // shape) - status/QC/price live on the variation+businessClient, not on
    // the product set itself, so find the specific variation matching each
    // requested sellerSku rather than trusting the outer record.
    const liveVariationBySku = new Map<string, [JsonRecord, JsonRecord]>();
    for (const sku of bySku.keys()) {
      const page = await client.getProducts({ sellerSku: sku, size: 5, shopId: shop_id });
      for (const product of page.products ?? []) {
        for (const variation of product.variations ?? []) {
          if (variation.sellerSku === sku) {
            liveVariationBySku.set(sku, [product, variation]);
          }
        }
      }
    }

    const notFound = Array.from(bySku.keys()).filter((sku) => !liveVariationBySku.has(sku));

    const priceUpdates: JsonRecord[] = [];
    const stockUpdates: JsonRecord[] = [];
    const statusUpdates: JsonRecord[] = [];
    for (const [sku, wanted] of bySku) {
      const pair = liveVariationBySku.get(sku);
      if (!pair) continue;
      const [product, variation] = pair;
      const variationId = variation.id; // productSid for feed calls

      if ("price" in wanted) {
        const currentPrice = variation.globalPrice?.value;
        if (currentPrice !== wanted.price) {
          priceUpdates.push({
            sellerSku: sku,
            id: variationId,
            category: product.category?.code,
            price: { currency: wanted.currency ?? "NGN", value: wanted.price },
          });
        }
      }

      if ("stock" in wanted) {
        stockUpdates.push({ sellerSku: sku, id: variationId, stock: wanted.stock });
      }

      if ("status" in wanted) {
        const businessClients = (variation.businessClients ?? [])
          .filter((bc: JsonRecord) => bc.status !== wanted.status)
          .map((bc: JsonRecord) => ({ businessClientCode: bc.code, status: wanted.status }));
        if (businessClients.length > 0) {
          statusUpdates.push({ id: variationId, sellerSku: sku, businessClients });
        }
      }
    }

    const plan = { price: priceUpdates, stock: stockUpdates, status: statusUpdates };

    if (dry_run) {
      return jsonResult({ matched: liveVariationBySku.size, not_found: notFound, plan });
    }

    const feedIds: Record<string, string[]> = { price: [], stock: [], status: [] };
    const CHUNK = 1000;
    const jobs: Array<[string, JsonRecord[], (items: JsonRecord[]) => Promise<JsonRecord>]> = [
      ["price", priceUpdates, (items) => client.updatePrice(items)],
      ["stock", stockUpdates, (items) => client.updateStock(items)],
      ["status", statusUpdates, (items) => client.updateStatus(items)],
    ];
    for (const [kind, items, fn] of jobs) {
      for (let i = 0; i < items.length; i += CHUNK) {
        const chunk = items.slice(i, i + CHUNK);
        if (chunk.length === 0) continue;
        const result = await fn(chunk);
        feedIds[kind].push(result.feedId);
      }
    }
    client.invalidateCache();
    await audit.record(
      "sync_products",
      { desired_count: desired.length },
      { plan_sizes: Object.fromEntries(Object.entries(plan).map(([k, v]) => [k, v.length])), feed_ids: feedIds },
      true,
    );

    return jsonResult({ matched: liveVariationBySku.size, not_found: notFound, plan, feed_ids: feedIds });
  },
);

registerTool(
  "list_products",
  {
    description: "One page of GET /catalog/products with the documented filters. Use `token` from the previous response to get the next page.",
    inputSchema: z.object({
      seller_sku: z.string().optional(),
      status: z.string().optional(),
      qc_status: z.string().optional(),
      shop_id: z.string().optional(),
      category_code: z.string().optional(),
      size: z.number().int().default(50),
      token: z.string().optional(),
    }),
  },
  async ({ seller_sku, status, qc_status, shop_id, category_code, size, token }) => {
    const { client } = await getCtx();
    return jsonResult(
      await client.getProducts({
        sellerSku: seller_sku,
        status,
        qcStatus: qc_status,
        shopId: shop_id,
        categoryCode: category_code,
        size,
        token,
      }),
    );
  },
);

registerTool(
  "get_stock",
  {
    description: "One page of GET /catalog/stock.",
    inputSchema: z.object({
      product_sids: z.array(z.string()).optional(),
      size: z.number().int().default(50),
      token: z.string().optional(),
    }),
  },
  async ({ product_sids, size, token }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getStock({ productSids: product_sids, size, token }));
  },
);

// ======================================================================
// 6. Find duplicate ("posted twice") products
// ======================================================================

registerTool(
  "find_duplicate_products",
  {
    description:
      "Flag products that look like the same real-world item listed more than once: exact GTIN/EAN/" +
      "barcode match, or same brand+category+images with a near-identical name. Jumia's seller API has " +
      "NO merge endpoint, so this only reports clusters with a suggested canonical listing (live " +
      "somewhere - ACTIVE + QC APPROVED on any business client - then oldest wins) - resolving it means " +
      "you decide, then call deactivate_products() on the ones you're dropping. Narrow with " +
      "`category_code` for large catalogs; this does a full paginated scan which gets expensive across " +
      "an entire multi-country catalog.",
    inputSchema: z.object({
      category_code: z.string().optional(),
      shop_id: z.string().optional(),
      max_products_scanned: z.number().int().default(3000),
      name_similarity_threshold: z.number().default(0.92),
    }),
  },
  async ({ category_code, shop_id, max_products_scanned, name_similarity_threshold }) => {
    const { client } = await getCtx();
    const products: JsonRecord[] = [];
    for await (const p of client.iterAllProducts({ categoryCode: category_code, shopId: shop_id, cached: true })) {
      products.push(p);
      if (products.length >= max_products_scanned) break;
    }

    const clusters = heuristics.findDuplicateCandidates(products, { nameSimilarityThreshold: name_similarity_threshold });
    return jsonResult({
      scanned: products.length,
      clusters: clusters.map((c) => ({ reason: c.reason, suggested_canonical: c.suggestedCanonical, products: c.products })),
    });
  },
);

// ======================================================================
// 6b. Variant fragments - the same item posted once per color instead of
// one product with a color variation
// ======================================================================

registerTool(
  "find_variant_fragments",
  {
    description:
      "Flag clusters of products that look like the same real item (a phone case, most of the time) " +
      "posted as a SEPARATE product per color, instead of one product with a color variation under a " +
      "shared parentSku. Different from find_duplicate_products: that tool needs near-identical names, " +
      "which two color-variant listings of the same case routinely do NOT have (different sellers/times, " +
      "wildly different title phrasing) - this one clusters by (brand, model, case-type) extracted from " +
      "the name instead, which is domain-informed for phone-case listings specifically (see " +
      "heuristics.ts's BRAND_PATTERNS/MODEL_PATTERNS/CASE_TYPE_PATTERNS - extend those for other product " +
      "categories).\n\n" +
      "Returns candidate clusters only (>= min_colors distinct, recognized colors), each with `flags`: " +
      "anomalies worth checking BEFORE merging (a price 2x the rest of the cluster, a 'bundle'/'screen " +
      "protector' mention meaning it's actually a different product, a weight in an inconsistent unit, " +
      "material keywords like 'leather'/'carbon fiber' suggesting a different physical product than its " +
      "cluster-mates). A flag is a prompt to go read that item's actual description, not proof of a real " +
      "problem - it can fire on marketing copy that only *mentions* an accessory. This NEVER merges or " +
      "writes anything; review the clusters (drop/fix flagged items, confirm the colors), then pass ONE " +
      "cluster into merge_variant_fragments to build the actual payload.",
    inputSchema: z.object({
      category_code: z.string().optional(),
      shop_id: z.string().optional(),
      max_products_scanned: z.number().int().default(3000),
      min_colors: z.number().int().default(2),
    }),
  },
  async ({ category_code, shop_id, max_products_scanned, min_colors }) => {
    const { client } = await getCtx();
    const products: JsonRecord[] = [];
    for await (const p of client.iterAllProducts({ categoryCode: category_code, shopId: shop_id, cached: true })) {
      products.push(p);
      if (products.length >= max_products_scanned) break;
    }
    const clusters = heuristics.findVariantFragments(products, { minColors: min_colors });
    return jsonResult({ scanned: products.length, clusters });
  },
);

registerTool(
  "merge_variant_fragments",
  {
    description:
      "Turns ONE (already reviewed) cluster from find_variant_fragments into a ready-to-submit " +
      "create_products payload plus the deactivate list for everything it supersedes. Per color: highest " +
      "price wins as the kept listing; every other listing at that color (and every other color) becomes a " +
      "deactivation entry. Shared description/short_description/package_content come from whichever " +
      "winner's copy is the MODAL match across all winners (after stripping color words) - not simply the " +
      "longest - so one outlier listing's stray claim can't become what every color inherits.\n\n" +
      "This is a pure builder - it does NOT call create_products or deactivate_products itself, and it " +
      "does NOT include `stock` in the result (look that up per winning variationId via get_stock and set " +
      "it yourself before calling create_products, same as every prior consolidation this session). Submit " +
      "the returned createPayload through the real create_products tool so it's visible/audited like any " +
      "other write, then look up live stock for the deactivateList and run it through deactivate_products.",
    inputSchema: z.object({
      cluster: z.record(z.string(), z.unknown()),
      business_client_code: z.string(),
      category: z.object({ code: z.string(), name: z.string() }).optional(),
      name_override: z.string().optional(),
      weight_override: z.string().optional(),
    }),
  },
  async ({ cluster, business_client_code, category, name_override, weight_override }) => {
    const result = heuristics.buildVariantMergePayload(cluster as unknown as heuristics.VariantFragmentCluster, business_client_code, {
      category,
      nameOverride: name_override,
      weightOverride: weight_override,
    });
    return jsonResult(result);
  },
);

// ======================================================================
// 6c. Content policy pre-check
// ======================================================================

registerTool(
  "check_content_policy",
  {
    description:
      "Scans text fields against heuristics.KNOWN_CONTENT_BLACKLIST - phrases already confirmed live to " +
      "trip Jumia's word blacklist (currently just 'screen protection', discovered via two real " +
      "create_products rejections). create_products/update_products already run this automatically and " +
      "block on a match; call this standalone to check copy BEFORE building a full payload, e.g. while " +
      "drafting a description. A clean result means 'nothing we've seen fail before', not 'guaranteed to " +
      "pass' - Jumia's actual blacklist isn't published and is almost certainly larger than this.",
    inputSchema: z.object({ fields: z.record(z.string(), z.string()) }),
  },
  async ({ fields }) => {
    return jsonResult({ issues: heuristics.scanContentPolicy(fields) });
  },
);

// ======================================================================
// 7. Orders
// ======================================================================

registerTool(
  "list_orders",
  {
    description:
      'One page of GET /orders. `status`/`country` accept comma-separated lists; omit `status` to get ' +
      'every status (there\'s no "ALL" value). Valid `country` codes: CI, DZ, EG, GH, KE, MA, NG, SN, TN, UG, ZA.',
    inputSchema: z.object({
      status: z.string().optional(),
      country: z.string().optional(),
      shop_id: z.string().optional(),
      created_after: z.string().optional(),
      created_before: z.string().optional(),
      size: z.number().int().optional(),
      token: z.string().optional(),
    }),
  },
  async ({ status, country, shop_id, created_after, created_before, size, token }) => {
    const { client } = await getCtx();
    return jsonResult(
      await client.getOrders({ status, country, shopId: shop_id, createdAfter: created_after, createdBefore: created_before, size, token }),
    );
  },
);

registerTool(
  "get_order_items",
  {
    description: "GET /orders/items for a specific order.",
    inputSchema: z.object({ order_id: z.string(), status: z.string().optional(), shop_id: z.string().optional() }),
  },
  async ({ order_id, status, shop_id }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getOrderItems(order_id, { status, shopId: shop_id }));
  },
);

registerTool(
  "cancel_order_items",
  {
    description:
      "Cancel one or more order items. Requires the VC - Order Manager role on the calling application/" +
      "user. No cancellation-reason field exists in this endpoint's schema - the audit log records who/" +
      "when this tool was called, but not a business reason, so capture that elsewhere if you need it " +
      "for SLA reporting.",
    inputSchema: z.object({ order_item_ids: z.array(z.string()) }),
  },
  async ({ order_item_ids }) => {
    const { client, audit } = await getCtx();
    await withAudit(client, audit, "cancel_order_items", { orderItemIds: order_item_ids }, () => client.cancelOrderItems(order_item_ids));
    return jsonResult({ cancelled: order_item_ids });
  },
);

// ======================================================================
// 8. Fulfillment / labels
// ======================================================================

registerTool(
  "get_shipment_providers",
  {
    description:
      "List shipment providers available for an order item, including whether each requires a caller-" +
      "supplied tracking code (use pack_orders_v2 if so).",
    inputSchema: z.object({ order_item_id: z.string() }),
  },
  async ({ order_item_id }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getShipmentProviders(order_item_id));
  },
);

registerTool(
  "pack_orders",
  {
    description:
      'Pack order items (v1). `order_items`: [{"id": "<orderItemId>", "shipmentProviderId": "..."}]. Use ' +
      "pack_orders_v2 instead for any provider where get_shipment_providers reports trackingCodeRequired=true.",
    inputSchema: z.object({ order_items: z.array(z.record(z.string(), z.unknown())) }),
  },
  async ({ order_items }) => {
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "pack_orders", { count: order_items.length }, () => client.packOrders(order_items));
    return jsonResult(result);
  },
);

registerTool(
  "pack_orders_v2",
  {
    description:
      "Pack order items (v2) - required when the shipment provider needs a caller-supplied tracking " +
      'code. `packages`: [{"orderItems": [...], "shipmentProviderId": "...", "trackingCode": "..."}].',
    inputSchema: z.object({ packages: z.array(z.record(z.string(), z.unknown())) }),
  },
  async ({ packages }) => {
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "pack_orders_v2", { count: packages.length }, () => client.packOrdersV2(packages));
    return jsonResult(result);
  },
);

registerTool(
  "mark_ready_to_ship",
  {
    description: "Mark packed order items ready to ship.",
    inputSchema: z.object({ order_item_ids: z.array(z.string()) }),
  },
  async ({ order_item_ids }) => {
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "mark_ready_to_ship", { orderItemIds: order_item_ids }, () =>
      client.markReadyToShip(order_item_ids),
    );
    return jsonResult(result);
  },
);

registerTool(
  "print_shipping_labels",
  {
    description:
      "Get printable shipping labels for order items. Returns success.labels[] with a `label` field per " +
      "item - inspect a real response to confirm its exact shape (raw bytes/base64/URL) before building " +
      "anything that assumes one; the published schema doesn't say.",
    inputSchema: z.object({ order_item_ids: z.array(z.string()) }),
  },
  async ({ order_item_ids }) => {
    const { client, audit } = await getCtx();
    const result = await withAudit(client, audit, "print_shipping_labels", { orderItemIds: order_item_ids }, () =>
      client.printShippingLabels(order_item_ids),
    );
    return jsonResult(result);
  },
);

// ======================================================================
// Consignment (shipping YOUR inventory in to Jumia's warehouses) & Payments
// ======================================================================

registerTool(
  "create_consignment",
  {
    description:
      "Create a consignment (inbound stock shipment to a Jumia warehouse). `products`: [{\"sku\": \"...\", " +
      '"quantity": 10, "labelCode": "..."}]. `shipping_date` format is \'YYYY-MM-DD HH:mm:ss\' (not ISO-' +
      "8601, despite looking like it). Returns {purchaseOrderNumber}.",
    inputSchema: z.object({
      shop_id: z.string(),
      business_client_code: z.string(),
      shipping_date: z.string(),
      products: z.array(z.record(z.string(), z.unknown())),
      comment: z.string().optional(),
    }),
  },
  async ({ shop_id, business_client_code, shipping_date, products, comment }) => {
    const { client, audit } = await getCtx();
    const result = await client.createConsignment(shop_id, business_client_code, shipping_date, products, comment);
    await audit.record("create_consignment", { shopId: shop_id, count: products.length }, result, true);
    return jsonResult(result);
  },
);

registerTool(
  "update_consignment",
  {
    description: "Update a consignment's shipping status. Dates are 'yyyy-MM-dd'.",
    inputSchema: z.object({
      purchase_order_number: z.string(),
      is_shipped: z.boolean().optional(),
      tracking_number: z.string().optional(),
      actual_departure_date: z.string().optional(),
      estimated_arrival_date: z.string().optional(),
      delivery_agent_phone_number: z.string().optional(),
      name_of_3pl: z.string().optional(),
    }),
  },
  async ({
    purchase_order_number,
    is_shipped,
    tracking_number,
    actual_departure_date,
    estimated_arrival_date,
    delivery_agent_phone_number,
    name_of_3pl,
  }) => {
    const { client, audit } = await getCtx();
    await client.updateConsignment(purchase_order_number, {
      isShipped: is_shipped,
      trackingNumber: tracking_number,
      actualDepartureDate: actual_departure_date,
      estimatedArrivalDate: estimated_arrival_date,
      deliveryAgentPhoneNumber: delivery_agent_phone_number,
      nameOf3PL: name_of_3pl,
    });
    await audit.record("update_consignment", { purchaseOrderNumber: purchase_order_number }, "ok", true);
    return jsonResult({ purchaseOrderNumber: purchase_order_number, updated: true });
  },
);

registerTool(
  "get_consignment_stock",
  {
    description: "Check received/quarantined/defective/canceled/returned/failed counts for stock sent to a Jumia warehouse.",
    inputSchema: z.object({ business_client_code: z.string(), sku: z.string() }),
  },
  async ({ business_client_code, sku }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getConsignmentStock(business_client_code, sku));
  },
);

registerTool(
  "get_payout_statements",
  {
    description:
      "List payout statements (for reconciling what Jumia has paid out against your own books). NOT " +
      "financial/tax advice - just the raw statement data.",
    inputSchema: z.object({
      created_after: z.string().optional(),
      page: z.number().int().optional(),
      size: z.number().int().optional(),
      paid: z.boolean().optional(),
      country: z.string().optional(),
      currency: z.string().optional(),
    }),
  },
  async ({ created_after, page, size, paid, country, currency }) => {
    const { client } = await getCtx();
    return jsonResult(await client.getPayoutStatements({ createdAfter: created_after, page, size, paid, country, currency }));
  },
);

// ======================================================================
// Accounts & cross-account reports
// ======================================================================

registerTool(
  "list_accounts",
  {
    description:
      "List every configured Jumia Vendor Center account: its name (what you pass as `account` to every " +
      "other tool), where its credentials are stored, and - with check=true, the default - whether its " +
      "login works and which shops it can see. To add or edit an account, the person runs /jumia-accounts " +
      "and uses Add account (in Claude Desktop without Claude Code: `node src/setup.ts --account <name>`) - " +
      "never paste refresh tokens into chat.",
    inputSchema: z.object({ check: z.boolean().default(true) }),
  },
  async ({ check }) => {
    const specs = await registry.specs();
    const accounts = await Promise.all(
      specs.map(async (spec) => {
        const stored = await readCredentials(spec.credentialsPath);
        const clientId = spec.seed?.clientId ?? stored?.client_id;
        const entry: Record<string, unknown> = {
          account: spec.name,
          source: spec.source,
          credentialsPath: spec.credentialsPath,
          label: stored?.label ?? null,
          clientId: clientId ? `...${clientId.slice(-6)}` : null,
        };
        if (check) {
          try {
            const ctx = await registry.get(spec.name);
            entry.loginOk = true;
            entry.shops = (await ctx.shops()).map((s) => ({
              id: s.id,
              name: s.name,
              countries: (s.businessClients ?? []).map((b: JsonRecord) => `${b.countryCode} ${b.shortCode ?? ""}`.trim()),
            }));
          } catch (e) {
            entry.loginOk = false;
            entry.error = (e as Error).message;
          }
        }
        return entry;
      }),
    );
    return jsonResult({
      accounts,
      note:
        accounts.length > 1
          ? "Several accounts are configured: every tool needs `account`; report tools also accept \"all\"."
          : "One account is configured: `account` may be omitted.",
    });
  },
);

const windowSchema = {
  period: z
    .enum(["today", "yesterday", "this_week", "last_week", "last_7_days", "this_month", "last_30_days"])
    .optional()
    .describe("Reporting window; default this_week (Monday 00:00 local time to now). Ignored if since/until are given."),
  since: z.string().optional().describe("Window start date, YYYY-MM-DD, local time."),
  until: z.string().optional().describe("Window end date (inclusive), YYYY-MM-DD, local time."),
  utc_offset_hours: z.number().default(3).describe("Local time zone offset used for the window; default 3 (EAT, Kenya)."),
};

function currentAccounts(): string[] {
  const names = accountScope.getStore()?.names;
  if (!names?.length) throw new Error("Internal error: report ran without an account scope.");
  return names;
}

registerTool(
  "orders_report",
  {
    description:
      "Order summary per account (and combined across accounts), computed server-side so it works for " +
      "hundreds of orders: for the window, how many orders reached each status (DELIVERED, FAILED, " +
      "RETURNED, CANCELED, ...) with item counts and amounts; how many were placed; and, as of now, how " +
      "many are still open (PENDING / READY_TO_SHIP / SHIPPED, with SHIPPED aged by days since placed).\n\n" +
      "Vendor Center has no delivered/returned date, so an order's status date is its last update " +
      "(updatedAt). Only orders created within `lookback_days` before the window start are scanned; " +
      "`coverage` says how many were scanned and whether the scan was truncated. Amounts are " +
      "totalAmountLocal (item + shipping) per currency.",
    inputSchema: z.object({
      ...windowSchema,
      lookback_days: z.number().int().default(60),
      max_orders: z.number().int().default(10_000),
    }),
  },
  async ({ period, since, until, utc_offset_hours, lookback_days, max_orders }) => {
    const window = reports.resolveWindow({ period, since, until, utcOffsetHours: utc_offset_hours });
    const results = await runForAccounts(registry, currentAccounts(), (ctx) =>
      reports.ordersReport(ctx.client, window, { lookbackDays: lookback_days, maxOrders: max_orders }),
    );
    const ok = results.filter((r) => r.ok && r.value).map((r) => r.value!.summary);
    return jsonResult({
      window: results.find((r) => r.ok)?.value?.window ?? null,
      accounts: results.map((r) => (r.ok ? { account: r.account, shops: r.shops, ...r.value } : { account: r.account, error: r.error })),
      ...(results.length > 1 ? { combined: reports.combineOrderSummaries(ok) } : {}),
    });
  },
);

registerTool(
  "returns_report",
  {
    description:
      "Failed deliveries and returns per account for the window, with Jumia's reason for each item and " +
      "the amounts: totals by status, items grouped by (status, reason), and - unless include_rows=false " +
      "- one row per item (order number, product, SKU, amounts, reason, Jumia's verification comment, " +
      "damage responsibility). Includes the returned items of mixed-status orders.\n\n" +
      "`batchUpdates` lists status timestamps shared by many orders at once - usually a Jumia bulk " +
      "update of old orders rather than this week's activity, so read those totals with care. Fetches " +
      "item details for up to max_orders_with_items orders per account (one API call each).",
    inputSchema: z.object({
      ...windowSchema,
      lookback_days: z.number().int().default(90),
      max_orders_with_items: z.number().int().default(300),
      include_rows: z.boolean().default(true),
    }),
  },
  async ({ period, since, until, utc_offset_hours, lookback_days, max_orders_with_items, include_rows }) => {
    const window = reports.resolveWindow({ period, since, until, utcOffsetHours: utc_offset_hours });
    const results = await runForAccounts(registry, currentAccounts(), (ctx) =>
      reports.returnsReport(ctx.client, window, {
        lookbackDays: lookback_days,
        maxOrdersWithItems: max_orders_with_items,
        includeRows: include_rows,
      }),
    );
    return jsonResult({
      accounts: results.map((r) => (r.ok ? { account: r.account, shops: r.shops, ...r.value } : { account: r.account, error: r.error })),
    });
  },
);

registerTool(
  "pending_shipments",
  {
    description:
      "Orders not yet handed to Jumia, per account, oldest first, with product names: `toPack` " +
      "(PENDING, yours to pack), `readyToShip` (packed, awaiting handover) and `atJumiaWarehouse` " +
      "(PENDING but fulfilled by Jumia - nothing for you to do). Each order lists its order item ids, " +
      "which pack_orders / mark_ready_to_ship need. Read-only.",
    inputSchema: z.object({
      lookback_days: z.number().int().default(30),
      utc_offset_hours: z.number().default(3),
    }),
  },
  async ({ lookback_days, utc_offset_hours }) => {
    const results = await runForAccounts(registry, currentAccounts(), (ctx) =>
      reports.pendingShipments(ctx.client, { lookbackDays: lookback_days, utcOffsetHours: utc_offset_hours }),
    );
    const ok = results.filter((r) => r.ok && r.value).map((r) => r.value!.groups);
    return jsonResult({
      accounts: results.map((r) => (r.ok ? { account: r.account, shops: r.shops, ...r.value } : { account: r.account, error: r.error })),
      ...(results.length > 1 ? { combined: reports.combineMoneyBuckets(ok) } : {}),
    });
  },
);

registerTool(
  "payout_report",
  {
    description:
      "Payout statements per account (and combined), from the public payout-statement API: one statement " +
      "per shop per week with item revenue, shipping fees and credits, other revenue, fees, refunds and " +
      "fees on refunds, subsidies, the payout amount and whether it has been paid. `totals` sums every " +
      "field per currency and splits payouts into paid / unpaid (weeks with a 0 payout are counted separately as " +
      "zeroPayoutStatements). Amounts are in local currency unless " +
      "currency=USD. The API gives weekly totals only - it cannot show which order or claim a payment " +
      "was for. Read-only.",
    inputSchema: z.object({
      since: z.string().optional().describe("Statements created on/after this date, YYYY-MM-DD; default 90 days ago."),
      paid: z.boolean().optional().describe("true: paid statements only; false: unpaid only; omit for both."),
      currency: z.enum(["LOCAL", "USD"]).default("LOCAL"),
      include_statements: z.boolean().default(true).describe("false returns the totals only."),
    }),
  },
  async ({ since, paid, currency, include_statements }) => {
    if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error(`since must be YYYY-MM-DD, got ${JSON.stringify(since)}.`);
    const createdAfter = since ?? new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    const results = await runForAccounts(registry, currentAccounts(), (ctx) =>
      payouts.payoutReport(ctx.client, { createdAfter, paid, currency, includeStatements: include_statements }),
    );
    const ok = results.filter((r) => r.ok && r.value).map((r) => r.value!.totals);
    return jsonResult({
      accounts: results.map((r) => (r.ok ? { account: r.account, shops: r.shops, ...r.value } : { account: r.account, error: r.error })),
      ...(results.length > 1 ? { combined: payouts.combineTotals(ok) } : {}),
    });
  },
);

// ======================================================================
// Aggregate workflow tools
// ======================================================================

registerTool(
  "daily_briefing",
  {
    description:
      "Morning overview in one call: today's + yesterday's order summary, pending fulfillment pipeline, " +
      "urgent orders (>2 days old), and payout totals. Replaces multi-tool chaining.",
    inputSchema: z.object({
      utc_offset_hours: z.number().default(3),
      lookback_days: z.number().int().default(30),
    }),
  },
  async ({ utc_offset_hours, lookback_days }) => {
    const { client } = await getCtx();
    return jsonResult(await workflows.dailyBriefing(client, { utcOffsetHours: utc_offset_hours, lookbackDays: lookback_days }));
  },
);

registerTool(
  "restock_check",
  {
    description:
      "Stock health report: out-of-stock items, low-stock items with burn rate, and return hotspots. " +
      "Cross-references current stock with recent returns to estimate days-until-zero.",
    inputSchema: z.object({
      low_stock_threshold: z.number().int().default(5),
      max_products: z.number().int().default(2000),
      lookback_days: z.number().int().default(30),
      utc_offset_hours: z.number().default(3),
    }),
  },
  async ({ low_stock_threshold, max_products, lookback_days, utc_offset_hours }) => {
    const { client } = await getCtx();
    return jsonResult(await workflows.restockCheck(client, {
      lowStockThreshold: low_stock_threshold,
      maxProducts: max_products,
      lookbackDays: lookback_days,
      utcOffsetHours: utc_offset_hours,
    }));
  },
);

registerTool(
  "stock_coverage",
  {
    description:
      "Check if current stock can fulfill all pending orders. Returns per-SKU shortfall for uncovered items.",
    inputSchema: z.object({
      lookback_days: z.number().int().default(30),
      utc_offset_hours: z.number().default(3),
    }),
  },
  async ({ lookback_days, utc_offset_hours }) => {
    const { client } = await getCtx();
    return jsonResult(await workflows.stockCoverage(client, { lookbackDays: lookback_days, utcOffsetHours: utc_offset_hours }));
  },
);

registerTool(
  "catalog_audit",
  {
    description:
      "Full catalog health scan: outdated listings, duplicates, content quality (short names/descriptions, " +
      "blacklist words), pricing issues, missing images. Returns actionable counts and top items per category.",
    inputSchema: z.object({
      max_products: z.number().int().default(2000),
      shop_id: z.string().optional(),
      category_code: z.string().optional(),
    }),
  },
  async ({ max_products, shop_id, category_code }) => {
    const { client } = await getCtx();
    return jsonResult(await workflows.catalogAudit(client, { maxProducts: max_products, shopId: shop_id, categoryCode: category_code }));
  },
);

async function main(): Promise<void> {
  const mcpServer = server as unknown as { setToolRequestHandlers(): void };
  mcpServer.setToolRequestHandlers();

  const rawServer = server.server;
  const handlers = (rawServer as unknown as { _requestHandlers: Map<string, Function> })._requestHandlers;
  const originalToolsList = handlers.get("tools/list")!;
  handlers.set("tools/list", async (...args: unknown[]) => {
    const result = await originalToolsList.apply(rawServer, args) as { tools: Array<{ inputSchema?: unknown }> };
    if (result?.tools) {
      for (const tool of result.tools) {
        if (tool.inputSchema) tool.inputSchema = fixSchemaPortability(tool.inputSchema);
      }
    }
    return result;
  });

  await server.connect(new StdioServerTransport());
}

// Only start the stdio transport when this file is run directly (`node
// src/server.ts`), never when it's just imported (e.g. by the smoke test)
// - the ESM equivalent of Python's `if __name__ == "__main__":` guard.
// Without this, importing the module for testing would open a real stdio
// listener and keep the process alive forever.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
