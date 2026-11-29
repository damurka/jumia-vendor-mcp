# Reference

How accounts are chosen, configuration variables, every tool, and the limits of Jumia's API. **To install and set up, see the [README](../README.md).**

## Contents

- [Multiple accounts](#multiple-accounts)
- [Non-secret configuration](#non-secret-configuration)
- [Tools](#tools)
- [Limitations (read before trusting the automation)](#limitations-read-before-trusting-the-automation)

## Multiple accounts

One server can work with several Vendor Center accounts at once (e.g. two
separate shops, each with its own login). Each account has a short name and
its own credentials file, so their tokens never overwrite each other:

```bash
node src/setup.ts --account alpha --label "Alpha Gadgets"
node src/setup.ts --account beta  --label "Beta Accessories"
node src/setup.ts --list          # names, sources and files - never secrets
```

Each account needs its own Self Authorization application's Client Id and a
freshly generated Refresh Token (see above). Names are lowercase letters,
digits, `-` or `_`; `all` is reserved. Newly added accounts show up on the
running server's next tool call - no restart needed.

Where accounts come from (`src/config.ts`):

| Source | Account name | File the rotated token lives in |
|---|---|---|
| `~/.config/jumia-vendor-mcp/accounts/<name>.json` (from `setup.ts --account`) | `<name>` | that file |
| `~/.config/jumia-vendor-mcp/credentials.json` (0.2.0 / plain `setup.ts`) | `default` | that file |
| `JUMIA_CLIENT_ID` + `JUMIA_REFRESH_TOKEN` environment variables (other MCP clients) | `JUMIA_ACCOUNT_NAME`, else `default` | that account's file |

How tools pick an account:

- **One account configured:** nothing changes - `account` can be omitted.
- **Several accounts:** every tool needs `account: "<name>"`. There is
  deliberately no default, so nothing is packed, cancelled or edited on the
  wrong shop. Results start with an `Account: <name> - <shop>` line.
- **`account: "all"`** (or `"alpha,beta"`) is accepted only by the read-only
  report tools - `orders_report`, `returns_report`, `pending_shipments`, `payout_report` - which
  return one section per account plus combined totals. If one account's login
  fails, the report still covers the others and shows that account's error.
- A `shop_id` that belongs to a different account is rejected before anything
  is sent.
- Every audit-log entry records its account.

Moving from a single 0.2.0 install: nothing to do - `credentials.json` keeps
working as `default`. To name it, move it to `accounts/<name>.json`. Then add
the other accounts with `/jumia-accounts` → Add account (or `setup.ts --account` outside Claude Code).

Credentials given as environment variables (other MCP clients) are matched by
Client Id: if the stored file for that account belongs to the same Client Id,
its (newer, rotated) token is used; if it belongs to a different one, the newly
configured credentials win and replace it. (0.2.0 always preferred the stored
file, which silently ignored newly entered credentials.) Token refreshes take a
lock on the account's file, so several server processes - e.g. several Claude
Code sessions - can share one account without spending the same token twice.

## Non-secret configuration

These are plain environment variables, not stored anywhere - set them if you
need to override a default (see `src/config.ts`'s module docstring for the
full picture). There is no `.env` file support at all; these must be real,
shell-exported environment variables (or, for a Claude Code plugin install,
values Claude Code passes through as env vars).

| Variable | Default | Purpose |
|---|---|---|
| `JUMIA_AUTH_BASE_URL` | `https://vendor-api.jumia.com` | OAuth token endpoint base |
| `JUMIA_API_BASE_URL` | `https://vendor-api.jumia.com` | Vendor Center API base |
| `JUMIA_SHOP_ID` | *(none)* | default `shopId` for tools that need one and aren't given one explicitly |
| `JUMIA_AUDIT_LOG` | `./data/audit.log` | path to the JSONL audit log of write actions (one file for all accounts; entries are tagged with `account`) |
| `JUMIA_RATE_LIMIT_RPM` | `200` | requests/minute cap per account, per Jumia's docs |
| `JUMIA_RATE_LIMIT_RPS` | `4` | requests/second cap per account, per Jumia's docs |
| `JUMIA_CONFIG_DIR` | `~/.config/jumia-vendor-mcp` | where `credentials.json` and `accounts/` live |
| `JUMIA_CLIENT_ID` / `JUMIA_REFRESH_TOKEN` | *(from stored credentials)* | credentials for one account (see [Multiple accounts](#multiple-accounts) for how they combine with stored files) - useful for CI/automation, the same role `FIREBASE_TOKEN` plays for Firebase CLI |
| `JUMIA_ACCOUNT_NAME` | `default` | which account `JUMIA_CLIENT_ID` / `JUMIA_REFRESH_TOKEN` belong to |

## Tools

| Tool | Requirement it maps to |
|---|---|
| `find_outdated_products` | 1. find outdated products that need to be removed |
| `deactivate_products` | 2. remove outdated products *(see [Limitations](#limitations-read-before-trusting-the-automation) - this deactivates, doesn't delete; automatically zeroes stock first)* |
| `update_products`, `update_price`, `update_stock` | 3. update products |
| `create_products` | 4. create new products, including images and all documented fields |
| `sync_products` | 5. keep products up to date (diffs a desired state against live data, pushes only what changed) |
| `find_duplicate_products` | 6. merge products posted as different products *(see [Limitations](#limitations-read-before-trusting-the-automation) - reports candidates, doesn't merge)* |
| `find_variant_fragments`, `merge_variant_fragments` | 6b. the same real item posted as a separate product per color instead of one product with a color variation - detects candidate clusters, then builds (but does not submit) the consolidated create/deactivate payload |
| `check_content_policy` | pre-flight scan against phrases already confirmed to trip Jumia's word blacklist; `create_products`/`update_products` run this automatically and block on a match |
| `list_orders`, `get_order_items`, `cancel_order_items` | 7. manage orders |
| `print_shipping_labels`, `pack_orders`(`_v2`), `mark_ready_to_ship`, `get_shipment_providers` | 8. print labels / fulfillment |
| `list_shops`, `list_brands`, `list_categories`, `get_attribute_set`, `list_products`, `get_stock`, `get_feed_status`, `create_consignment`, `update_consignment`, `get_consignment_stock`, `get_payout_statements` | reference data, warehouse inbound stock, payouts, and polling async feed results |
| `list_accounts` | configured accounts, their shops, and whether each login works ([Multiple accounts](#multiple-accounts)) |
| `orders_report` | per account and combined: orders that reached each status in a window (default this week, Monday-start, EAT), orders placed, and what's still open now - computed server-side |
| `returns_report` | failed deliveries and returns in a window with Jumia's reason, comment and amounts per item, grouped by reason; flags bulk status updates |
| `pending_shipments` | orders still to pack / ready to ship / held at Jumia's warehouse, oldest first, with product names and order item ids |
| `payout_report` | weekly payout statements per account and combined: item revenue, shipping fees, fees, refunds, subsidies, payout, paid or not; totals per currency with paid / unpaid / zero-payout weeks (public payout-statement API: weekly totals, no per-order lines) |

Every write tool (create/update/deactivate/cancel/pack/etc) appends a line to
a local JSONL audit log (`JUMIA_AUDIT_LOG`, default `./data/audit.log`)
before returning - `{ts, action, request, result, ok, error}` per call. Given
how much of this is one-way (see below), that trail is worth keeping.

## Limitations (read before trusting the automation)

### Structural gaps in the API itself

**No delete, only deactivate.** The published API has no endpoint to delete
a product. `status` can only be set to `ACTIVE`/`INACTIVE` by a seller;
`DELETED` shows up as a *read-only* value on `list_products` - only Jumia's
own catalog ops can actually remove a listing. `deactivate_products` sets
`INACTIVE`; treat any request to "delete" or "remove" a product as a request
to deactivate it, and tell whoever's asking that a true delete needs a
request to Jumia (account manager / catalog support), not an API call.

**No merge.** There's no endpoint to merge two listings of the same real
product (which would need to consolidate reviews, ranking history, and
stock). `find_duplicate_products` only *detects* likely duplicates (GTIN
match, or brand+category+images+fuzzy-name match) and suggests which one to
keep - resolving it is still "review the list, then deactivate the ones
you're dropping," done by a person.

**Only the mutable fields are actually mutable.** Per the docs' own table:
`update_products` can change additional category, brand, config attributes,
GTIN barcode, simple attributes, and variation - it explicitly **cannot**
change the main image, main category, or parent SKU (and price/initial stock
go through the separate `update_price`/`update_stock` feeds, not this one).
If "keep products up to date" means fixing a wrong main image or category on
an existing listing, there's no API for that at all - it has to be
recreated, or handled by Jumia support.

**No cancellation-reason field.** `cancel_order_items`'s schema is just a
list of order item IDs - no reason code, no comment. If you need that for
SLA/audit reporting, capture it in your own system when you call the tool;
the audit log records who/when, not why.

**No product-level "last sold" query.** `get_sales_order_item` looks up one
specific order item by ID, not "when did this SKU last sell" - to build that
you'd page through `list_orders`/`get_order_items` yourself and join on SKU,
which is expensive across a large order history. Not wired into
`find_outdated_products` for that reason; if you need it, it's a natural
next heuristic to add once you've decided how far back "recent" means.

### Caveats specific to this project's own heuristics

**"Outdated" and "duplicate" are both heuristics we invented**, not Jumia
concepts - see `src/heuristics.ts`'s module docstring for exactly what
signals they use and why. Tune the grace-period parameters (or add your own
rule) to match your catalog; don't treat the default thresholds as
authoritative.

**`find_variant_fragments` is domain-informed, not universal.** It clusters
by (brand, model, case-type) extracted from the product name via patterns
seeded from a real catalog of ~700 phone-case listings - see
`heuristics.ts`'s `BRAND_PATTERNS`/`MODEL_PATTERNS`/`CASE_TYPE_PATTERNS` if
you need to extend it for another product category. Its `flags` on a cluster
(price outlier, bundle/different-material keywords, weight-unit anomaly) are
prompts to go read that listing's actual description, not proof of a real
problem - they fire on marketing copy too (e.g. "attaches to MagSafe
wallets" flags as a wallet-material mention). `merge_variant_fragments`
never calls `create_products`/`deactivate_products` itself - it only builds
the payload, so every write still goes through the normal, visible, audited
tool calls.

**`check_content_policy`'s blacklist is only what's failed live so far**,
not Jumia's actual (unpublished) word blacklist - currently just one
confirmed phrase ("screen protection"). A clean scan means "hasn't failed
this way before," not "guaranteed to pass" - `create_products`/
`update_products` still surface Jumia's real validation error for anything
not yet on the list.

### API behavior that disagrees with its own docs

Confirmed against a live account:

- `GET /orders` with only `createdAfter` silently stops about **91 days**
  later, while still reporting `isLastPage: true` - a 90-day lookback lost the
  newest five days of orders. The report tools (`src/reports.ts`) therefore
  always request explicit 30-day `createdAfter`/`createdBefore` slices and
  de-duplicate; do the same if you page `list_orders` over long ranges.
- Orders have no delivered/returned/failed date. `updatedAt` (last status
  change) is the closest thing, and Jumia sometimes bulk-updates old orders
  (e.g. 29 returns all stamped within one minute), so `returns_report` lists
  such batches under `batchUpdates`.

- `product.name` on `GET /catalog/products` is a plain string, not the
  documented `{"value": ...}` object - `src/heuristics.ts` matches the live
  shape.
- The create-product schema types `brand.code`/`category.code` as `number`,
  but the docs' own changelog says the live API actually returns/expects
  *strings* - confirmed live too.
- `create_products`' `parentSku` is documented as optional but is actually
  required - omitting it on a standalone product fails with "Required
  field [Product.ParentSKU] is missing or null." For a non-variant
  listing, just set it equal to `sellerSku`.
- `deactivate_products`/`update_stock`/`update_price` need the *variation*
  id (`variations[].id` from `GET /catalog/products`), not the top-level
  product-set `id` - passing the product-set id fails with "Product by
  Sid [...] not found." `find_outdated_products` rows already carry the
  right one as `variation_id`; a raw `list_products` read does not make
  this distinction obvious.
- `print_shipping_labels`'s `label` field has no documented shape (raw
  bytes? base64? a URL?) - inspect a real response before building anything
  downstream that assumes one.
- `GET /catalog/products?status=INACTIVE` hangs/times out server-side -
  confirmed with a raw `fetch` bypassing this project's own client entirely,
  so it's a live API issue, not a bug here. `status=ACTIVE` and an
  unfiltered list both work fine. Workaround: page through the full catalog
  with no status filter and check each variation's businessClient `status`
  client-side instead of asking the API to filter by INACTIVE for you.
- `GET /orders/items` returns a JSON **array** of `{orderId, orderNumber,
  items}` objects, not a bare object - easy to miss since a single-order
  query returns a one-element array that looks like it could be the object
  itself.

### Operational notes

**Rate limits are enforced per Mastershop** (200 requests/minute, capped at
4/second) - `src/http.ts`'s rate limiter paces every call against that, one
limiter per configured account. If you run multiple instances of this server
against the same Mastershop simultaneously, they don't share limiter state
and can collectively blow past it (token refreshes, by contrast, are locked
across processes - see [Multiple accounts](#multiple-accounts)).

**Not covered at all**, because the published API doesn't expose it: returns
and refunds, reviews/ratings, competitor/buybox price monitoring, tax and
duties compliance, and content-score/SEO optimization of listings (there's a
[content guideline](https://guidescontentjumiang.wordpress.com/) worth
following manually when writing product copy, but nothing in the API scores
or validates it for you).
