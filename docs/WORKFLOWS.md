# Jumia Vendor Center — Operational Workflows

Call `list_accounts` first in a session to get the account name, then pass `account` to every tool.

## Efficiency Rules

- **Use aggregate tools first** — they do multiple API calls server-side in one tool call:
  - `daily_briefing` → morning overview (orders, fulfillment, payouts)
  - `restock_check` → stock health (out-of-stock, low-stock, return hotspots)
  - `stock_coverage` → can current stock fulfill pending orders?
  - `catalog_audit` → dead listings, duplicates, quality, pricing issues
- For order summaries: `orders_report` (server-side), never paginate `list_orders`
- For returns: `returns_report`, never list_orders + get_order_items per order
- `list_products` and `list_orders` default to `summary=true` (compact output)
- Report tools accept `account: "all"` for cross-account summaries
- End every workflow with ACTION ITEMS ranked by urgency

---

## 1. Restock Decision

**When:** "do I need to buy", "restock", "what should I order", "running low"

**Quick:** `restock_check` — returns out-of-stock items, low-stock items with days-until-zero burn rate, and return hotspots.

**Manual** (when you need more control):
1. `pending_shipments` — count units per SKU committed to unfulfilled orders
2. `returns_report period=last_30_days include_rows=true` — count returns per SKU, split resellable vs damaged
3. `get_stock` for active product variation IDs
4. Calculate: `net_available = stock - committed + resellable_returns`
5. Present: SKU | Product | Stock | Committed | Returns | Net Available | Action
6. Flags: ≤5 available → RESTOCK, <0 → URGENT, 2+ damaged returns/30d → CHECK SUPPLIER

## 2. Returns & Failed Deliveries Analysis

**When:** "returns", "failed deliveries", "what came back", "refunds"

1. `returns_report` for the period (default: last_week)
2. Categorize by blame:
   - **COURIER**: damaged in transit, late delivery timeout, lost
   - **CUSTOMER**: refused, changed mind, wrong address, duplicate order
   - **SELLER**: wrong item, QC defect, bad packaging, not as described
   - **JUMIA**: warehouse damage, lost in warehouse, system error
3. Sum financial impact per blame category
4. Flag patterns: same product returned 3+ times in 30 days
5. Present: blame | count | amount | claimable?
6. COURIER and JUMIA blame = claimable — total the claimable amount

## 3. Daily / Weekly Report

**When:** "daily report", "weekly report", "briefing", "summary"

**Daily — quick:** `daily_briefing` — today + yesterday orders, fulfillment pipeline, urgent orders (>2 days), payout totals.

**Daily — detailed:**
1. `orders_report period=yesterday`
2. `pending_shipments` — what needs packing, aging
3. `returns_report period=yesterday`
4. `restock_check` — stock alerts
5. Present: NEW ORDERS | TO PACK (aging) | DELIVERED | RETURNS | STOCK ALERTS | ACTION ITEMS

**Weekly:**
1. `orders_report period=last_week` + same shifted back 7 days (for trend)
2. `returns_report period=last_week`
3. `payout_report`
4. Calculate: delivery rate %, return rate %, week-over-week change
5. Present: ORDERS (trend) | REVENUE | RETURNS (rate + reasons) | PAYOUTS | ACTION ITEMS

## 4. Payout Tracking

**When:** "how much am I owed", "payout", "payment"

1. `payout_report include_statements=true` (last 90 days)
2. Split: PAID (total, by week), UNPAID (total, oldest date)
3. `orders_report` for same period — sum delivered values as EXPECTED
4. Compare: if PAID + UNPAID < EXPECTED by >5%, flag the gap
5. Show breakdown: item revenue | shipping | commissions | refund deductions | fees | net
6. Present: PAID | UNPAID | EXPECTED | GAP | Oldest unpaid age

## 5. Fulfillment Pipeline

**When:** "orders to pack", "fulfillment", "shipping", "handover"

1. `pending_shipments` — toPack, readyToShip, atJumiaWarehouse with aging
2. `returns_report period=last_7_days` — recent failures
3. Present as pipeline:
   - TO PACK (count) — oldest: N days [order item IDs, products, days waiting]
   - READY TO SHIP (count) — oldest: N days since packed
   - SHIPPED (count)
   - FAILED DELIVERY (count this week) — with reasons
4. TO PACK >24h = URGENT, READY TO SHIP >48h = LATE
5. Offer: "Pack these?" → `pack_orders` → `mark_ready_to_ship`

## 6. Stock for Pending Orders

**When:** "can I fulfill", "stock check", "do I have enough"

**Quick:** `stock_coverage` — per-SKU shortfall for all pending orders.

**Manual** (order-level detail):
1. `pending_shipments` — all pending order items
2. Sum quantity needed per SKU
3. `get_stock` for those variation IDs
4. Calculate shortfall per SKU
5. Present: SKU | Product | Needed | In Stock | Shortfall
6. List unfulfillable orders (oldest first = SLA breach soonest)
7. Suggest: PACK (fulfillable), CANCEL (no stock, oldest SLA), RESTOCK (buy list)

## 7. Product Management

**When:** "create product", "add listing", "update price", "edit product"

**Create:**
1. Search manufacturer specs — NEVER invent descriptions
2. `list_categories` → `get_attribute_set` for required attributes
3. `check_content_policy` — verify copy
4. `create_products` with parentSku = sellerSku for standalone
5. `get_feed_status` — poll until done, check QC

**Update:**
1. `list_products seller_sku=X` — get variation_id (NOT product set id)
2. Right tool: `update_price` / `update_stock` / `update_products`
3. `get_feed_status` — confirm

**Refine:**
1. Pull product details
2. Assess: description length, images, attributes, price
3. Compare competitor listings
4. Suggest specific improvements

## 8. Catalog Audit

**When:** "audit", "check listings", "catalog health", "cleanup"

**Quick:** `catalog_audit` — combined scan: dead listings, duplicates, content quality, pricing, missing images.

**Manual** (stage by stage):
1. `find_outdated_products` — dead listings → DEACTIVATE
2. `find_duplicate_products` + `find_variant_fragments` → MERGE/DEACTIVATE
3. Scan ACTIVE: flag short descriptions, few images, missing attributes → FIX
4. Cross-reference with `orders_report` — zero sales 60 days → REPRICE/DEACTIVATE
5. Summary: X deactivate | X merge | X fix | X reprice | X healthy
