/**
 * Aggregate workflow tools that combine multiple API calls into single
 * high-value operations. These reduce token usage by doing server-side
 * aggregation instead of multi-turn tool chaining.
 */
import type { VendorApiClient } from "./client.ts";
import type { JsonRecord } from "./heuristics.ts";
import { flattenListings, findOutdatedProducts, findDuplicateCandidates, scanContentPolicy } from "./heuristics.ts";
import * as reports from "./reports.ts";
import * as payouts from "./payouts.ts";

// ------------------------------------------------------------------
// 1. Daily briefing — one call for the morning overview
// ------------------------------------------------------------------

export interface BriefingOptions {
  utcOffsetHours?: number;
  lookbackDays?: number;
  maxOrders?: number;
}

export async function dailyBriefing(
  client: VendorApiClient,
  options: BriefingOptions = {},
): Promise<JsonRecord> {
  const utcOffsetHours = options.utcOffsetHours ?? 3;
  const lookbackDays = options.lookbackDays ?? 30;
  const maxOrders = options.maxOrders ?? 5000;

  const todayWindow = reports.resolveWindow({ period: "today", utcOffsetHours });
  const yesterdayWindow = reports.resolveWindow({ period: "yesterday", utcOffsetHours });

  const [todayOrders, yesterdayOrders, pending, payoutData] = await Promise.all([
    reports.ordersReport(client, todayWindow, { lookbackDays, maxOrders }),
    reports.ordersReport(client, yesterdayWindow, { lookbackDays, maxOrders }),
    reports.pendingShipments(client, { lookbackDays, utcOffsetHours }),
    payouts.payoutReport(client, {
      createdAfter: new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10),
      includeStatements: false,
    }),
  ]);

  const toPack = pending.groups.toPack;
  const readyToShip = pending.groups.readyToShip;

  const urgentOrders = pending.orders
    .filter((o: JsonRecord) => {
      const created = Date.parse(String(o.createdAt ?? ""));
      return !isNaN(created) && (Date.now() - created) > 2 * 86_400_000;
    })
    .slice(0, 10);

  return {
    today: todayOrders.summary,
    yesterday: yesterdayOrders.summary,
    fulfillment: {
      toPack: { orders: toPack.orders, items: toPack.items, amount: toPack.amount },
      readyToShip: { orders: readyToShip.orders, items: readyToShip.items, amount: readyToShip.amount },
    },
    urgentOrders: urgentOrders.length > 0 ? urgentOrders.map((o: JsonRecord) => ({
      orderId: o.orderId,
      orderNumber: o.orderNumber,
      status: o.status,
      ageDays: Math.floor((Date.now() - Date.parse(String(o.createdAt))) / 86_400_000),
      items: o.items?.length,
    })) : [],
    payouts: payoutData.totals,
  };
}

// ------------------------------------------------------------------
// 2. Restock check — stock vs pending orders vs returns
// ------------------------------------------------------------------

export interface RestockOptions {
  lowStockThreshold?: number;
  maxProducts?: number;
  lookbackDays?: number;
  utcOffsetHours?: number;
}

export async function restockCheck(
  client: VendorApiClient,
  options: RestockOptions = {},
): Promise<JsonRecord> {
  const threshold = options.lowStockThreshold ?? 5;
  const maxProducts = options.maxProducts ?? 2000;
  const lookbackDays = options.lookbackDays ?? 30;
  const utcOffsetHours = options.utcOffsetHours ?? 3;

  const products: JsonRecord[] = [];
  for await (const p of client.iterAllProducts({ status: "ACTIVE", cached: true })) {
    products.push(p);
    if (products.length >= maxProducts) break;
  }

  const variationIds = products.flatMap((p) =>
    (p.variations ?? []).map((v: JsonRecord) => v.id),
  ).filter(Boolean);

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

  const window = reports.resolveWindow({
    period: undefined,
    since: new Date(Date.now() - lookbackDays * 86_400_000).toISOString().slice(0, 10),
    until: new Date().toISOString().slice(0, 10),
    utcOffsetHours,
  });
  const returnsData = await reports.returnsReport(client, window, {
    lookbackDays,
    maxOrdersWithItems: 200,
    includeRows: true,
  });

  const returnsBySku: Record<string, number> = {};
  for (const row of returnsData.rows ?? []) {
    const sku = String(row.sellerSku ?? "");
    if (sku) returnsBySku[sku] = (returnsBySku[sku] ?? 0) + 1;
  }

  const flat = flattenListings(products);
  const needsRestock: JsonRecord[] = [];
  const outOfStock: JsonRecord[] = [];

  for (const listing of flat) {
    const stock = stockByVariationId[listing.variation_id] ?? 0;
    const returns = returnsBySku[listing.seller_sku] ?? 0;

    if (stock === 0) {
      outOfStock.push({
        sellerSku: listing.seller_sku,
        name: listing.name,
        variationId: listing.variation_id,
        stock: 0,
        recentReturns: returns,
      });
    } else if (stock <= threshold) {
      needsRestock.push({
        sellerSku: listing.seller_sku,
        name: listing.name,
        variationId: listing.variation_id,
        stock,
        recentReturns: returns,
        daysUntilZero: returns > 0 ? Math.ceil(stock / (returns / lookbackDays)) : undefined,
      });
    }
  }

  needsRestock.sort((a, b) => (a.stock as number) - (b.stock as number));

  return {
    scanned: flat.length,
    threshold,
    outOfStock: outOfStock.length,
    lowStock: needsRestock.length,
    outOfStockItems: outOfStock.slice(0, 50),
    lowStockItems: needsRestock.slice(0, 50),
    returnHotspots: Object.entries(returnsBySku)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 20)
      .map(([sku, count]) => ({ sellerSku: sku, returns: count })),
  };
}

// ------------------------------------------------------------------
// 3. Stock coverage — can pending orders be fulfilled?
// ------------------------------------------------------------------

export async function stockCoverage(
  client: VendorApiClient,
  options: { lookbackDays?: number; utcOffsetHours?: number } = {},
): Promise<JsonRecord> {
  const lookbackDays = options.lookbackDays ?? 30;
  const utcOffsetHours = options.utcOffsetHours ?? 3;

  const pending = await reports.pendingShipments(client, { lookbackDays, utcOffsetHours });

  const skuDemand: Record<string, { quantity: number; orders: string[] }> = {};
  for (const order of pending.orders) {
    for (const item of order.items ?? []) {
      const sku = String(item.sellerSku ?? "");
      if (!sku) continue;
      if (!skuDemand[sku]) skuDemand[sku] = { quantity: 0, orders: [] };
      skuDemand[sku].quantity += 1;
      skuDemand[sku].orders.push(String(order.orderNumber ?? order.orderId));
    }
  }

  const skus = Object.keys(skuDemand);
  if (skus.length === 0) return { pendingOrders: 0, allCovered: true, items: [] };

  const stockBySku: Record<string, number> = {};
  for (const sku of skus) {
    const page = await client.getProducts({ sellerSku: sku, size: 5 });
    for (const product of page.products ?? []) {
      for (const variation of product.variations ?? []) {
        if (variation.sellerSku === sku) {
          const stockPage = await client.getStock({ productSids: [variation.id], size: 1 });
          const stockItem = (stockPage.products ?? []).find((s: JsonRecord) => s.id === variation.id);
          if (stockItem) stockBySku[sku] = stockItem.globalStock ?? 0;
        }
      }
    }
  }

  const items = skus.map((sku) => {
    const demand = skuDemand[sku]!;
    const stock = stockBySku[sku] ?? 0;
    return {
      sellerSku: sku,
      needed: demand.quantity,
      inStock: stock,
      covered: stock >= demand.quantity,
      shortfall: Math.max(0, demand.quantity - stock),
      orderCount: demand.orders.length,
    };
  });

  const uncovered = items.filter((i) => !i.covered);

  return {
    pendingOrders: pending.orders.length,
    uniqueSkus: skus.length,
    allCovered: uncovered.length === 0,
    uncoveredCount: uncovered.length,
    items: items.sort((a, b) => b.shortfall - a.shortfall),
  };
}

// ------------------------------------------------------------------
// 4. Catalog audit — quality, pricing, duplicates, dead listings
// ------------------------------------------------------------------

export interface CatalogAuditOptions {
  maxProducts?: number;
  shopId?: string;
  categoryCode?: string;
}

export async function catalogAudit(
  client: VendorApiClient,
  options: CatalogAuditOptions = {},
): Promise<JsonRecord> {
  const maxProducts = options.maxProducts ?? 2000;

  const products: JsonRecord[] = [];
  for await (const p of client.iterAllProducts({
    shopId: options.shopId,
    categoryCode: options.categoryCode,
    cached: true,
  })) {
    products.push(p);
    if (products.length >= maxProducts) break;
  }

  const variationIds = products.flatMap((p) =>
    (p.variations ?? []).map((v: JsonRecord) => v.id),
  ).filter(Boolean);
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

  const outdated = findOutdatedProducts(products, { stockByVariationId });
  const duplicates = findDuplicateCandidates(products, { nameSimilarityThreshold: 0.92 });
  const flat = flattenListings(products);

  const contentIssues: JsonRecord[] = [];
  const pricingIssues: JsonRecord[] = [];
  const missingImages: JsonRecord[] = [];

  for (const product of products) {
    const name = typeof product.name === "string" ? product.name : product.name?.value;
    const description = product.description?.value ?? product.description;
    const images = product.images ?? [];

    const textFields: Record<string, string | undefined> = { name, description };
    const policyHits = scanContentPolicy(textFields);
    if (policyHits.length > 0) {
      contentIssues.push({
        sellerSku: product.variations?.[0]?.sellerSku,
        name,
        issues: policyHits,
      });
    }

    if (!name || name.length < 20) {
      contentIssues.push({
        sellerSku: product.variations?.[0]?.sellerSku,
        name,
        issues: [{ field: "name", phrase: "too short (<20 chars)" }],
      });
    }

    if (!description || (typeof description === "string" && description.length < 50)) {
      contentIssues.push({
        sellerSku: product.variations?.[0]?.sellerSku,
        name,
        issues: [{ field: "description", phrase: "missing or too short (<50 chars)" }],
      });
    }

    if (images.length === 0) {
      missingImages.push({
        sellerSku: product.variations?.[0]?.sellerSku,
        name,
      });
    }

    for (const variation of product.variations ?? []) {
      const price = variation.globalPrice?.value;
      const salePrice = variation.globalPrice?.salePrice?.value;
      if (salePrice && price && salePrice >= price) {
        pricingIssues.push({
          sellerSku: variation.sellerSku,
          name,
          issue: "sale price >= regular price",
          price,
          salePrice,
        });
      }
      if (!price || price <= 0) {
        pricingIssues.push({
          sellerSku: variation.sellerSku,
          name,
          issue: "no price or zero price",
        });
      }
    }
  }

  return {
    scanned: products.length,
    listings: flat.length,
    outdated: { count: outdated.length, items: outdated.slice(0, 20).map((f) => ({ listing: f.listing, reasons: f.reasons })) },
    duplicates: { clusters: duplicates.length, items: duplicates.slice(0, 10).map((c) => ({ reason: c.reason, products: c.products.length })) },
    contentIssues: { count: contentIssues.length, items: contentIssues.slice(0, 20) },
    pricingIssues: { count: pricingIssues.length, items: pricingIssues.slice(0, 20) },
    missingImages: { count: missingImages.length, items: missingImages.slice(0, 20) },
    summary: {
      healthy: flat.length - outdated.length - contentIssues.length - pricingIssues.length - missingImages.length,
      needsAttention: outdated.length + contentIssues.length + pricingIssues.length + missingImages.length,
      duplicateClusters: duplicates.length,
    },
  };
}
