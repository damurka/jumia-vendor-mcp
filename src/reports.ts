/**
 * Read-only reports built from the orders API, summarised server-side.
 *
 * Why these exist: answering "what was delivered / returned / still pending
 * this week" with the raw list_orders tool means paging through hundreds of
 * orders (each page of 100-300 is too large to hand back to an LLM client in
 * one piece) and calling get_order_items once per order for reasons. These
 * functions do that paging and totting-up here and return small summaries,
 * per account, that combine cleanly across accounts.
 *
 * Date handling: Vendor Center has no "delivered at" / "returned at" field.
 * An order's `updatedAt` (its last status change) is used as the date of its
 * current status. That is usually right, but Jumia sometimes bulk-updates
 * old orders, so the returns report flags such batches explicitly.
 *
 * Windows are in local business time (utc_offset_hours, default +3 = EAT,
 * Kenya); a week starts on Monday.
 */
import type { VendorApiClient } from "./client.ts";
import type { JsonRecord } from "./heuristics.ts";

const DAY_MS = 86_400_000;

// ----------------------------------------------------------------------
// Windows
// ----------------------------------------------------------------------

export interface ReportWindow {
  start: Date;
  end: Date;
  utcOffsetHours: number;
}

export type Period = "today" | "yesterday" | "this_week" | "last_week" | "last_7_days" | "this_month" | "last_30_days";

/** Midnight (local) of the local calendar day containing `instant`, as a UTC instant. */
function localMidnight(instant: Date, offsetMs: number): Date {
  const local = new Date(instant.getTime() + offsetMs);
  const midnightLocalAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(midnightLocalAsUtc - offsetMs);
}

function parseLocalDate(value: string, offsetMs: number): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw new Error(`Dates must be YYYY-MM-DD, got ${JSON.stringify(value)}.`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - offsetMs);
}

/**
 * The reporting window. Explicit `since`/`until` (YYYY-MM-DD, local, `until`
 * inclusive) win over `period`; with neither, the window is this week
 * (Monday 00:00 local to now).
 */
export function resolveWindow(
  options: { period?: Period; since?: string; until?: string; utcOffsetHours?: number },
  now: Date = new Date(),
): ReportWindow {
  const utcOffsetHours = options.utcOffsetHours ?? 3;
  const offsetMs = utcOffsetHours * 3_600_000;
  const today = localMidnight(now, offsetMs);
  const localDow = new Date(now.getTime() + offsetMs).getUTCDay(); // 0 = Sunday
  const monday = new Date(today.getTime() - ((localDow + 6) % 7) * DAY_MS);

  if (options.since || options.until) {
    const start = options.since ? parseLocalDate(options.since, offsetMs) : monday;
    const end = options.until ? new Date(parseLocalDate(options.until, offsetMs).getTime() + DAY_MS) : now;
    if (end <= start) throw new Error("`until` must be on or after `since`.");
    return { start, end, utcOffsetHours };
  }

  const local = new Date(now.getTime() + offsetMs);
  switch (options.period ?? "this_week") {
    case "today":
      return { start: today, end: now, utcOffsetHours };
    case "yesterday":
      return { start: new Date(today.getTime() - DAY_MS), end: today, utcOffsetHours };
    case "this_week":
      return { start: monday, end: now, utcOffsetHours };
    case "last_week":
      return { start: new Date(monday.getTime() - 7 * DAY_MS), end: monday, utcOffsetHours };
    case "last_7_days":
      return { start: new Date(today.getTime() - 6 * DAY_MS), end: now, utcOffsetHours };
    case "this_month": {
      const first = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - offsetMs);
      return { start: first, end: now, utcOffsetHours };
    }
    case "last_30_days":
      return { start: new Date(today.getTime() - 29 * DAY_MS), end: now, utcOffsetHours };
  }
}

export function formatLocal(instant: Date, utcOffsetHours: number): string {
  const local = new Date(instant.getTime() + utcOffsetHours * 3_600_000);
  const sign = utcOffsetHours >= 0 ? "+" : "-";
  const abs = Math.abs(utcOffsetHours);
  const hh = String(Math.floor(abs)).padStart(2, "0");
  const mm = String(Math.round((abs % 1) * 60)).padStart(2, "0");
  return `${local.toISOString().slice(0, 16).replace("T", " ")} (UTC${sign}${hh}:${mm})`;
}

function describeWindow(w: ReportWindow) {
  return { start: formatLocal(w.start, w.utcOffsetHours), end: formatLocal(w.end, w.utcOffsetHours) };
}

function inWindow(iso: unknown, w: ReportWindow): boolean {
  if (typeof iso !== "string") return false;
  const t = Date.parse(iso);
  return t >= w.start.getTime() && t < w.end.getTime();
}

// ----------------------------------------------------------------------
// Money / bucket arithmetic (per currency, so mixed-country accounts add up correctly)
// ----------------------------------------------------------------------

export type Money = Record<string, number>;

function addMoney(target: Money, currency: string | undefined, value: unknown): void {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return;
  const c = currency || "?";
  target[c] = Math.round(((target[c] ?? 0) + n) * 100) / 100;
}

export interface Bucket {
  orders: number;
  items: number;
  amount: Money;
}

function emptyBucket(): Bucket {
  return { orders: 0, items: 0, amount: {} };
}

function addOrder(bucket: Bucket, order: JsonRecord): void {
  bucket.orders += 1;
  bucket.items += Number(order.totalItems ?? 0) || 0;
  addMoney(bucket.amount, order.totalAmountLocal?.currency, order.totalAmountLocal?.value);
}

function mergeBuckets(into: Bucket, from: Bucket): void {
  into.orders += from.orders;
  into.items += from.items;
  for (const [c, v] of Object.entries(from.amount)) addMoney(into.amount, c, v);
}

function mergeBucketMaps(into: Record<string, Bucket>, from: Record<string, Bucket>): void {
  for (const [k, b] of Object.entries(from)) {
    into[k] ??= emptyBucket();
    mergeBuckets(into[k], b);
  }
}

// ----------------------------------------------------------------------
// Fetching
// ----------------------------------------------------------------------

export interface FetchOrdersResult {
  orders: JsonRecord[];
  truncated: boolean;
  createdAfter: string;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Confirmed live (2026-11-29): GET /orders with only `createdAfter` silently
 * stops about 91 days later - a 90-day lookback lost the newest 5 days of
 * orders while still reporting isLastPage=true. So the range is always
 * requested in explicit slices of this many days, each with its own
 * createdBefore, and the results de-duplicated.
 */
const ORDER_SLICE_DAYS = 30;

/**
 * Every order created between `createdAfter` and `until` (default now),
 * optionally filtered by status, paging through each slice. Stops at
 * `maxOrders` and says so.
 */
export async function fetchOrders(
  client: VendorApiClient,
  options: { createdAfter: Date; until?: Date; status?: string; maxOrders?: number },
): Promise<FetchOrdersResult> {
  const maxOrders = options.maxOrders ?? 10_000;
  const createdAfter = isoDate(options.createdAfter);
  const until = options.until ?? new Date();
  const seen = new Set<string>();
  const orders: JsonRecord[] = [];

  for (let sliceStart = options.createdAfter; sliceStart.getTime() <= until.getTime(); ) {
    // createdBefore is a date; ask for one extra day so slice boundaries
    // (and time zones) can't drop orders - duplicates are removed below.
    const sliceEnd = new Date(sliceStart.getTime() + ORDER_SLICE_DAYS * DAY_MS);
    let token: string | undefined;
    for (;;) {
      const page = await client.getOrders({
        createdAfter: isoDate(sliceStart),
        createdBefore: isoDate(new Date(sliceEnd.getTime() + DAY_MS)),
        status: options.status,
        size: 300,
        token,
      });
      for (const o of page.orders ?? []) {
        const key = String(o.id ?? o.number);
        if (seen.has(key)) continue;
        seen.add(key);
        orders.push(o);
        if (orders.length >= maxOrders) return { orders, truncated: true, createdAfter };
      }
      token = page.nextToken ?? undefined;
      if (!token || page.isLastPage) break;
    }
    sliceStart = sliceEnd;
  }
  return { orders, truncated: false, createdAfter };
}

/** Item details for many orders, a few at a time (the HTTP layer rate-limits as well). */
async function fetchItemsForOrders(client: VendorApiClient, orders: JsonRecord[], concurrency = 4): Promise<Map<string, JsonRecord[]>> {
  const out = new Map<string, JsonRecord[]>();
  let next = 0;
  async function worker(): Promise<void> {
    while (next < orders.length) {
      const order = orders[next++];
      const resp = (await client.getOrderItems(String(order.id))) as unknown;
      // The endpoint returns [{orderId, orderNumber, items: [...]}].
      const groups = Array.isArray(resp) ? (resp as JsonRecord[]) : [resp as JsonRecord];
      out.set(String(order.id), groups.flatMap((g) => (g?.items ?? []) as JsonRecord[]));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, orders.length) }, worker));
  return out;
}

const MULTIPLE_STATUS = "Multiple Status";
const OPEN_STATUSES = ["PENDING", "READY_TO_SHIP", "SHIPPED"];

// ----------------------------------------------------------------------
// orders_report
// ----------------------------------------------------------------------

export interface OrdersSummary {
  /** Orders whose current status was set inside the window, by that status. */
  statusChangedInWindow: Record<string, Bucket>;
  /** Orders created inside the window, whatever their status now. */
  placedInWindow: Bucket;
  /** Orders not finished yet, as of now (whenever they were placed, within the lookback). */
  openNow: Record<string, Bucket>;
  /** SHIPPED-but-not-delivered orders by days since they were placed. */
  shippedAgeDays: Record<string, Bucket>;
}

function ageBand(days: number): string {
  if (days <= 3) return "0-3";
  if (days <= 7) return "4-7";
  if (days <= 14) return "8-14";
  return "15+";
}

export function summariseOrders(orders: JsonRecord[], window: ReportWindow, now: Date = new Date()): OrdersSummary {
  const summary: OrdersSummary = { statusChangedInWindow: {}, placedInWindow: emptyBucket(), openNow: {}, shippedAgeDays: {} };
  for (const order of orders) {
    const status = order.hasMultipleStatus ? MULTIPLE_STATUS : String(order.status ?? "UNKNOWN");
    if (inWindow(order.updatedAt, window)) {
      summary.statusChangedInWindow[status] ??= emptyBucket();
      addOrder(summary.statusChangedInWindow[status], order);
    }
    if (inWindow(order.createdAt, window)) addOrder(summary.placedInWindow, order);
    if (OPEN_STATUSES.includes(status)) {
      summary.openNow[status] ??= emptyBucket();
      addOrder(summary.openNow[status], order);
      if (status === "SHIPPED") {
        const days = Math.floor((now.getTime() - Date.parse(String(order.createdAt))) / DAY_MS);
        const band = ageBand(days);
        summary.shippedAgeDays[band] ??= emptyBucket();
        addOrder(summary.shippedAgeDays[band], order);
      }
    }
  }
  return summary;
}

export function combineOrderSummaries(summaries: OrdersSummary[]): OrdersSummary {
  const total: OrdersSummary = { statusChangedInWindow: {}, placedInWindow: emptyBucket(), openNow: {}, shippedAgeDays: {} };
  for (const s of summaries) {
    mergeBucketMaps(total.statusChangedInWindow, s.statusChangedInWindow);
    mergeBuckets(total.placedInWindow, s.placedInWindow);
    mergeBucketMaps(total.openNow, s.openNow);
    mergeBucketMaps(total.shippedAgeDays, s.shippedAgeDays);
  }
  return total;
}

export async function ordersReport(
  client: VendorApiClient,
  window: ReportWindow,
  options: { lookbackDays?: number; maxOrders?: number } = {},
) {
  const lookbackDays = options.lookbackDays ?? 60;
  const fetched = await fetchOrders(client, {
    createdAfter: new Date(window.start.getTime() - lookbackDays * DAY_MS),
    maxOrders: options.maxOrders,
  });
  return {
    window: describeWindow(window),
    coverage: { createdAfter: fetched.createdAfter, ordersScanned: fetched.orders.length, truncated: fetched.truncated },
    summary: summariseOrders(fetched.orders, window),
  };
}

// ----------------------------------------------------------------------
// returns_report
// ----------------------------------------------------------------------

export interface ReturnRow {
  orderNumber: string;
  itemStatus: string;
  statusDate: string;
  orderPlaced: string;
  product: string;
  sellerSku: string;
  productAmount: number;
  shippingAmount: number;
  currency: string;
  reason: string;
  comment: string | null;
  responsibility: string | null;
  damage: string | null;
}

const NO_REASON = "(no reason given)";

export function returnRowsFromItems(order: JsonRecord, items: JsonRecord[], utcOffsetHours: number): ReturnRow[] {
  const currency = String(order.totalAmountLocal?.currency ?? order.country?.currencyCode ?? "?");
  return items
    .filter((it) => it.status === "FAILED" || it.status === "RETURNED")
    .map((it) => {
      const detail = Array.isArray(it.statusDetail) ? (it.statusDetail[0] ?? {}) : {};
      return {
        orderNumber: String(order.number),
        itemStatus: String(it.status),
        statusDate: formatLocal(new Date(String(order.updatedAt)), utcOffsetHours).slice(0, 10),
        orderPlaced: formatLocal(new Date(String(order.createdAt)), utcOffsetHours).slice(0, 10),
        product: String(it.product?.name ?? ""),
        sellerSku: String(it.product?.sellerSku ?? ""),
        productAmount: Number(it.paidPriceLocal ?? 0) || 0,
        shippingAmount: Number(it.shippingAmountLocal ?? 0) || 0,
        currency,
        reason: detail.reason ? String(detail.reason) : NO_REASON,
        comment: detail.issueVerificationComments ?? null,
        responsibility: detail.damageResponsibility ?? null,
        damage: detail.damageLevelReason ?? null,
      };
    });
}

export interface ReasonGroup {
  itemStatus: string;
  reason: string;
  items: number;
  productAmount: Money;
  totalAmount: Money;
}

export function groupReturnRows(rows: ReturnRow[]): ReasonGroup[] {
  const groups = new Map<string, ReasonGroup>();
  for (const r of rows) {
    const key = `${r.itemStatus}|${r.reason}`;
    let g = groups.get(key);
    if (!g) {
      g = { itemStatus: r.itemStatus, reason: r.reason, items: 0, productAmount: {}, totalAmount: {} };
      groups.set(key, g);
    }
    g.items += 1;
    addMoney(g.productAmount, r.currency, r.productAmount);
    addMoney(g.totalAmount, r.currency, r.productAmount + r.shippingAmount);
  }
  return Array.from(groups.values()).sort((a, b) => a.itemStatus.localeCompare(b.itemStatus) || b.items - a.items);
}

/** Status timestamps shared by many orders at once - a sign of a Jumia bulk update rather than real activity. */
export function findBatchUpdates(orders: JsonRecord[], minOrders = 10): Array<{ updatedAtMinute: string; orders: number }> {
  const byMinute = new Map<string, number>();
  for (const o of orders) {
    const minute = String(o.updatedAt ?? "").slice(0, 16);
    if (minute) byMinute.set(minute, (byMinute.get(minute) ?? 0) + 1);
  }
  return Array.from(byMinute.entries())
    .filter(([, n]) => n >= minOrders)
    .map(([updatedAtMinute, n]) => ({ updatedAtMinute: `${updatedAtMinute} UTC`, orders: n }));
}

export async function returnsReport(
  client: VendorApiClient,
  window: ReportWindow,
  options: { lookbackDays?: number; maxOrders?: number; maxOrdersWithItems?: number; includeRows?: boolean } = {},
) {
  const lookbackDays = options.lookbackDays ?? 90;
  const maxOrdersWithItems = options.maxOrdersWithItems ?? 300;
  const fetched = await fetchOrders(client, {
    createdAfter: new Date(window.start.getTime() - lookbackDays * DAY_MS),
    // An order created after the window can't have changed status inside it.
    until: window.end,
    maxOrders: options.maxOrders,
  });
  const relevant = fetched.orders.filter(
    (o) => inWindow(o.updatedAt, window) && (o.status === "FAILED" || o.status === "RETURNED" || o.hasMultipleStatus),
  );
  const withItems = relevant.slice(0, maxOrdersWithItems);
  const itemsByOrder = await fetchItemsForOrders(client, withItems);
  const rows = withItems.flatMap((o) => returnRowsFromItems(o, itemsByOrder.get(String(o.id)) ?? [], window.utcOffsetHours));

  const totals: Record<string, { items: number; productAmount: Money; totalAmount: Money }> = {};
  for (const r of rows) {
    totals[r.itemStatus] ??= { items: 0, productAmount: {}, totalAmount: {} };
    totals[r.itemStatus].items += 1;
    addMoney(totals[r.itemStatus].productAmount, r.currency, r.productAmount);
    addMoney(totals[r.itemStatus].totalAmount, r.currency, r.productAmount + r.shippingAmount);
  }

  return {
    window: describeWindow(window),
    coverage: {
      createdAfter: fetched.createdAfter,
      ordersScanned: fetched.orders.length,
      truncated: fetched.truncated,
      ordersMatched: relevant.length,
      ordersWithItemDetail: withItems.length,
    },
    totals,
    byReason: groupReturnRows(rows),
    batchUpdates: findBatchUpdates(relevant),
    ...(options.includeRows === false ? {} : { rows }),
  };
}

// ----------------------------------------------------------------------
// pending_shipments
// ----------------------------------------------------------------------

export async function pendingShipments(
  client: VendorApiClient,
  options: { lookbackDays?: number; utcOffsetHours?: number; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const utcOffsetHours = options.utcOffsetHours ?? 3;
  const fetched = await fetchOrders(client, {
    createdAfter: new Date(now.getTime() - (options.lookbackDays ?? 30) * DAY_MS),
    until: now,
    status: "PENDING,READY_TO_SHIP",
  });
  const itemsByOrder = await fetchItemsForOrders(client, fetched.orders);

  const groups: Record<"toPack" | "readyToShip" | "atJumiaWarehouse", Bucket> = {
    toPack: emptyBucket(),
    readyToShip: emptyBucket(),
    atJumiaWarehouse: emptyBucket(),
  };
  const orders = fetched.orders
    .map((o) => {
      const group: keyof typeof groups =
        o.status === "READY_TO_SHIP" ? "readyToShip" : o.hasItemsFulfilledByJumia ? "atJumiaWarehouse" : "toPack";
      addOrder(groups[group], o);
      return {
        group,
        orderId: String(o.id),
        orderNumber: String(o.number),
        status: String(o.status),
        placed: formatLocal(new Date(String(o.createdAt)), utcOffsetHours),
        hoursWaiting: Math.floor((now.getTime() - Date.parse(String(o.createdAt))) / 3_600_000),
        prepaid: !!o.isPrepayment,
        deliveryOption: o.deliveryOption ?? null,
        region: o.shippingAddress?.region ?? null,
        city: o.shippingAddress?.city ?? null,
        total: { value: o.totalAmountLocal?.value ?? null, currency: o.totalAmountLocal?.currency ?? null },
        items: (itemsByOrder.get(String(o.id)) ?? []).map((it) => ({
          orderItemId: String(it.id),
          product: String(it.product?.name ?? ""),
          sellerSku: String(it.product?.sellerSku ?? ""),
          price: Number(it.paidPriceLocal ?? 0) || 0,
          fulfilledByJumia: !!it.isFulfilledByJumia,
          trackingNumber: it.trackingNumber ?? null,
        })),
      };
    })
    .sort((a, b) => b.hoursWaiting - a.hoursWaiting);

  return { asOf: formatLocal(now, utcOffsetHours), coverage: { createdAfter: fetched.createdAfter, truncated: fetched.truncated }, groups, orders };
}

export function combineMoneyBuckets(buckets: Array<Record<string, Bucket>>): Record<string, Bucket> {
  const total: Record<string, Bucket> = {};
  for (const b of buckets) mergeBucketMaps(total, b);
  return total;
}
