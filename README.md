# jumia-vendor-mcp

An MCP server for Jumia's Vendor Center API (GPM catalog + GOP orders), built
against the OpenAPI spec published at
`https://vendorcenter.jumia.com/api-docs/openapi.yaml` (fetched 2026-09-05).
Implemented in TypeScript, run directly by Node (no build step).

It exposes the catalog/order operations as MCP tools so an MCP client (Claude
Desktop, Claude Code, Cursor, Windsurf, or any other MCP-compatible LLM tool)
can call them directly, plus a few heuristic "review list" tools
(`find_outdated_products`, `find_duplicate_products`, `find_variant_fragments`)
for things the API has no native concept of - read **[Limitations](#limitations-read-before-trusting-the-automation)**
before you rely on those.

## Contents

- [Quick start](#quick-start)
- [Prerequisite](#prerequisite)
- [Install from GitHub (recommended)](#install-from-github-recommended)
- [Install from a local clone (development)](#install-from-a-local-clone-development)
- [Claude Desktop app](#claude-desktop-app)
- [Other MCP clients](#other-mcp-clients)
- [Getting Vendor Center credentials](#getting-vendor-center-credentials)
- [Multiple accounts](#multiple-accounts)
- [Non-secret configuration](#non-secret-configuration)
- [Verifying it works](#verifying-it-works)
- [Tools](#tools)
- [Limitations](#limitations-read-before-trusting-the-automation)
- [Releasing](#releasing)
- [Repo layout](#repo-layout)

## Quick start

Install from GitHub (needs [Node.js >= 24](https://nodejs.org/) and Claude Code):

```bash
claude plugin marketplace add damurka/jumia-vendor-mcp
claude plugin install jumia-vendor-mcp@jumia-vendor-mcp
```

Then, in a Claude Code session, run `/plugin configure jumia-vendor-mcp` and
enter your Client Id and Refresh Token (see
[Getting Vendor Center credentials](#getting-vendor-center-credentials)).
Ask "which shop is this" to check it's connected.

Working on the code instead? See [Install from a local clone](#install-from-a-local-clone-development).
Using the Claude Desktop app? See [Claude Desktop app](#claude-desktop-app).
Using another MCP client? See [Other MCP clients](#other-mcp-clients).

## Prerequisite

**[Node.js >= 24](https://nodejs.org/) must be installed and on PATH.** The
MCP server runs the `.ts` sources directly with Node's native type stripping -
there is no build step. If Node is missing or older, the plugin's MCP
connection fails to start: `claude mcp list` shows it as not connected, which
is the first place to look if nothing works.

## Install from GitHub (recommended)

This is the way to use the plugin day to day. You get released versions only:
the marketplace on `main` points at the latest release tag, not at unreleased
work (see [Releasing](#releasing)).

### Install

```bash
claude plugin marketplace add damurka/jumia-vendor-mcp
claude plugin install jumia-vendor-mcp@jumia-vendor-mcp
```

Claude Code copies the plugin into
`~/.claude/plugins/cache/jumia-vendor-mcp/jumia-vendor-mcp/<version>/` and
installs its npm dependencies there automatically - there is nothing to
`npm install` yourself.

### Configure

**Accounts panel (recommended)** - in a Claude Code session, run:

```
/jumia-accounts
```

A panel opens with your accounts as a numbered list (`1. alpha`,
`2. beta`, ...) and **+ Add account**. Select an account (click it, or press
its number) to edit just that account:

| Field | Notes |
|---|---|
| Name | the short name you pass as `account` (`alpha`); renaming moves its file |
| Shop label | optional, e.g. the shop name |
| Client Id | from Vendor Center → Settings → Applications; leave blank to keep |
| Refresh token | from **Generate Token**; leave blank to keep, type to replace |

Then **Save**, **Test login** (logs in and shows the account's shops),
**Delete** (asks to confirm) or **Back**. Changes apply on the plugin's next
request - no restart. What you type in the panel is handled by the plugin
itself: it never starts a Claude turn and is never sent to the model. The
refresh token is visible while you type it (the panel has no password field),
then saved only to that account's file and never shown again.

The first time, Claude Code asks whether to turn on the plugin's panel. The
panel uses Claude Code's plugin hooks API (early access); if it doesn't load
on your Claude Code version, use one of the options below - the MCP tools work
either way.

**One account, without the panel** - `/plugin configure jumia-vendor-mcp`:
fill in **Client Id** and **Refresh Token**, and optionally **Account name**
(default `default`). The token is kept in Claude Code's credential storage;
once used, the current (rotated) token is also kept in
`~/.config/jumia-vendor-mcp/`. Then run `/mcp` and reconnect
`jumia-vendor-center`.

**Several accounts from a terminal** - the setup script in the installed copy
(it needs no dependencies). Find the folder with `claude mcp list`, or use the
cache path above:

```bash
node ~/.claude/plugins/cache/jumia-vendor-mcp/jumia-vendor-mcp/<version>/src/setup.ts --account alpha --label "Alpha Gadgets"
node ~/.claude/plugins/cache/jumia-vendor-mcp/jumia-vendor-mcp/<version>/src/setup.ts --account beta  --label "Beta Accessories"
```

```powershell
# Windows PowerShell
node "$HOME\.claude\plugins\cache\jumia-vendor-mcp\jumia-vendor-mcp\<version>\src\setup.ts" --account alpha
```

Accounts are stored in `~/.config/jumia-vendor-mcp/`, outside the plugin, so
they survive plugin updates and are shared by every install on the machine.
The running server picks new accounts up on its next tool call. See
[Multiple accounts](#multiple-accounts) for how tools choose between them.

### Update

- **Auto-update:** `/plugin` → Marketplaces → `jumia-vendor-mcp` → turn on
  auto-update. Claude Code then installs new releases on its own (it's off by
  default for third-party marketplaces).
- **Manually:** `claude plugin update jumia-vendor-mcp@jumia-vendor-mcp`, then
  `/mcp` → reconnect.
- **Stay on one release:** add the marketplace at a tag instead:
  `claude plugin marketplace add damurka/jumia-vendor-mcp#jumia-vendor-mcp--v0.3.0`.

Your accounts and credentials are not touched by updates.

## Install from a local clone (development)

Use this to change the plugin or test unreleased work. Nothing here is
updated automatically.

### Install

```bash
git clone https://github.com/damurka/jumia-vendor-mcp.git
cd jumia-vendor-mcp
npm install
npm test && npm run typecheck
```

Then either load it for one session without installing anything (changes to
the code take effect on the next `/mcp` reconnect or new session):

```bash
claude --plugin-dir /absolute/path/to/jumia-vendor-mcp
```

or install it from the clone as a local marketplace (Claude Code copies it
into its cache, so reinstall after changing the code):

```bash
claude plugin marketplace add /absolute/path/to/jumia-vendor-mcp
claude plugin install jumia-vendor-mcp@jumia-vendor-mcp
```

Don't keep a GitHub install and a local one enabled at the same time - both
register a `jumia-vendor-center` MCP server. Disable one with
`claude plugin disable jumia-vendor-mcp@<marketplace>`.

### Configure

Run the setup script from the clone - one account per command:

```bash
node src/setup.ts --account alpha --label "Alpha Gadgets"
node src/setup.ts --account beta  --label "Beta Accessories"
node src/setup.ts --list
```

or `node src/setup.ts` for a single account (stored as `default`). These are
the same files a GitHub install uses (`~/.config/jumia-vendor-mcp/`), so a
clone and an installed plugin share accounts. To keep development accounts
separate, set `JUMIA_CONFIG_DIR` to another folder for both the setup script
and the server.

`/plugin configure jumia-vendor-mcp` also works when the clone is installed
as a local marketplace.

## Claude Desktop app

The Claude Desktop chat app doesn't run Claude Code plugins; it installs
local MCP servers as **Desktop Extensions**. Every release ships one.

### Install

**If you use Claude Code too**, run `/jumia-desktop` there: it downloads the
extension matching your plugin version into Downloads, opens the folder, and
tells you the one step left (step 2 below). It also tells you when Claude
Desktop already has that version, or still has an old hand-added entry.

Otherwise:

1. Download `jumia-vendor-mcp-<version>.mcpb` from the
   [latest release](https://github.com/damurka/jumia-vendor-mcp/releases/latest).
2. Claude Desktop → **Settings → Extensions → Install Extension...** and pick
   the file. Desktop warns that the extension is unsigned - expected for a
   self-published extension.
3. Needs [Node.js >= 24](https://nodejs.org/) installed: the extension runs the
   server's TypeScript directly with your Node.

If you added this server to `claude_desktop_config.json` by hand earlier,
remove that `jumia-vendor-center` entry so it doesn't run twice.

### Configure

- **Accounts already set up on this computer** - in Claude Code
  (`/jumia-accounts`) or with `setup.ts` - are used automatically: they live
  in `~/.config/jumia-vendor-mcp/`, which the extension reads. Leave the
  extension's fields empty.
- **Nothing set up yet** - either fill in the extension's optional
  **Client Id**, **Refresh Token** and **Account name** fields (one account;
  the token is kept in Claude Desktop's secure storage), or add accounts from
  a terminal: `node src/setup.ts --account <name>` in a clone.

All tools and reports work, including `account: "all"`. The
`/jumia-accounts` panel is a Claude Code feature and isn't available in
Claude Desktop.

### Update

Self-published extensions don't update themselves: install the new
release's `.mcpb` the same way - after the Claude Code plugin updates, running
`/jumia-desktop` fetches the matching one. Your accounts are not affected.

## Other MCP clients

For Cursor, Windsurf, Cline, Zed, or any other MCP client that isn't
plugin-aware, use a local clone:

```bash
git clone https://github.com/damurka/jumia-vendor-mcp.git
cd jumia-vendor-mcp
npm install
node src/setup.ts --account alpha     # repeat per account, or plain `node src/setup.ts` for one
```

`setup.ts` prompts for a Client Id and a hidden Refresh Token, validates them
against the live API, and stores them under `~/.config/jumia-vendor-mcp/` -
outside the project, so nothing can be committed by accident.

Then register the server as a stdio process (adjust the path):

```json
{
  "mcpServers": {
    "jumia-vendor-center": {
      "command": "node",
      "args": ["/absolute/path/to/jumia-vendor-mcp/src/server.ts"]
    }
  }
}
```

Alternatively put `JUMIA_CLIENT_ID` / `JUMIA_REFRESH_TOKEN` (and optionally
`JUMIA_ACCOUNT_NAME`) in that block's `env` object, if the client supports
one - but only in a config file that isn't checked into version control: it's
plaintext, not secure storage.

## Getting Vendor Center credentials

Every install method above needs the same two values from each Vendor
Center account:

1. **Register a Self Authorization application**: Settings -> Applications
   -> Create Application -> Self Authorization. Unlike a Web Application,
   this needs no human present to log in - required for a server that runs
   unattended/on a schedule.
2. Use **Generate Token** on that application to get a Refresh Token.

There's no way to script either step - it's a manual, one-time action in
Vendor Center's UI, by design of their platform. Every person who uses this
server does this once, in their own account, exactly like `firebase login`
needs a real browser session once.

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
| `/plugin configure` fields, or `JUMIA_CLIENT_ID` + `JUMIA_REFRESH_TOKEN` | `JUMIA_ACCOUNT_NAME` (plugin field "Account name"), else `default` | that account's file |

How tools pick an account:

- **One account configured:** nothing changes - `account` can be omitted.
- **Several accounts:** every tool needs `account: "<name>"`. There is
  deliberately no default, so nothing is packed, cancelled or edited on the
  wrong shop. Results start with an `Account: <name> - <shop>` line.
- **`account: "all"`** (or `"alpha,beta"`) is accepted only by the read-only
  report tools - `orders_report`, `returns_report`, `pending_shipments` - which
  return one section per account plus combined totals. If one account's login
  fails, the report still covers the others and shows that account's error.
- A `shop_id` that belongs to a different account is rejected before anything
  is sent.
- Every audit-log entry records its account.

Moving from a single 0.2.0 install: nothing to do - `credentials.json` keeps
working as `default`. To name it, move it to `accounts/<name>.json`. Then add
the other accounts with `setup.ts --account`.

Credentials configured through `/plugin configure` (or env vars) are matched by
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

## Verifying it works

Run the tests and typecheck:

```bash
npm test        # node --test, no separate test-framework install needed
npm run typecheck
```

Run the server directly to sanity-check it starts:

```bash
npm start   # or: node src/server.ts
```

It talks MCP over stdio and will just sit there waiting for a client - that's
expected; Ctrl-C to stop.

**After a `git pull` or any dependency change, run `npm install` again.**
Unlike a `uv`-managed Python project, Node doesn't auto-sync dependencies on
every launch - a stale `node_modules` fails loudly (module-not-found) rather
than self-healing.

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

## Releasing

Claude Code decides that users have an update only when
`.claude-plugin/plugin.json`'s `version` changes, installs each version into
its own cache directory, and installs npm dependencies there automatically -
but only because `package.json` pins **exact** versions and
`package-lock.json` is committed. `npm run release:check` (run in CI) enforces
all of that.

To release version X.Y.Z:

1. On a branch: set `version` to X.Y.Z in `.claude-plugin/plugin.json` and
   `package.json`, run `npm install` (updates the lockfile), and add a
   `## [X.Y.Z]` section to `CHANGELOG.md`. Keep `version` out of
   `marketplace.json`. Merge once CI is green.
2. On an up-to-date, clean `main`:
   ```bash
   claude plugin tag --push      # creates and pushes jumia-vendor-mcp--vX.Y.Z
   ```
3. `.github/workflows/release.yml` then runs CI on the tag, creates the GitHub
   Release with the changelog section as notes (versions like `1.0.0-rc.1`
   become pre-releases) with the Claude Desktop extension attached, and
   commits to `main` a `marketplace.json` whose
   plugin `source` is
   `{"source": "url", "url": "https://github.com/damurka/jumia-vendor-mcp.git", "ref": "<tag>", "sha": "<commit>"}`
   - so new installs and `claude plugin update` get exactly the release, not
   unreleased work on `main`. (An HTTPS `url`, not `{"source": "github"}`:
   Claude Code clones `github` sources over SSH, which fails for anyone
   without a GitHub SSH key.)

Users with auto-update on for this marketplace get the release automatically;
others run `claude plugin update jumia-vendor-mcp@jumia-vendor-mcp`. To stay
on one release, add the marketplace as
`damurka/jumia-vendor-mcp#jumia-vendor-mcp--vX.Y.Z`.

If `main` is branch-protected against pushes from GitHub Actions, the last
step fails after the release is created; apply it by hand with
`node scripts/pin-marketplace.ts <tag> <commit sha> damurka/jumia-vendor-mcp`
and merge that change.

## Repo layout

```
src/
  util/mutex.ts      - promise-chaining async mutex (no built-in JS equivalent of asyncio.Lock)
  credentials.ts     - per-user credential files, one per account (Firebase-CLI style), outside the
                       project, plus the cross-process lock used during token refresh
  setup.ts           - `node src/setup.ts [--account <name>]`, the one-time interactive login (CLI
                       path; `/plugin configure jumia-vendor-mcp` is the other, via userConfig)
  config.ts          - env/config loading and account discovery
  accounts.ts        - per-account contexts and the rules for which account a tool call uses
  accountAdmin.ts    - add / edit / rename / delete / test accounts (used by the panel)
  accounts-cli.ts    - JSON-over-stdin front for accountAdmin.ts that the panel runs
  desktopExtension.ts, desktop-extension-cli.ts - /jumia-desktop: fetch the matching Claude Desktop extension
  auth.ts            - OAuth2 refresh-token handling, with rotation persisted via credentials.ts
  reports.ts         - server-side order / returns / pending-shipment summaries (pure, unit-tested)
  http.ts            - rate limiting, retry/backoff, per-service error-shape normalization
  stringSimilarity.ts - a from-scratch, verified-against-Python port of difflib's ratio()
  client.ts          - one method per documented endpoint
  heuristics.ts      - "outdated" / "duplicate" / "variant fragment" detection + merge-payload
                       building + content-policy scanning (pure, unit-tested)
  audit.ts           - append-only JSONL write-action log
  server.ts          - the actual MCP tool definitions
tests/
  heuristics.test.ts    - heuristics, no network
  client.test.ts        - client.ts against a fake HTTP layer (checks paths/payloads)
  configAndAuth.test.ts - credential file precedence + rotation persistence, no real file/network
  accounts.test.ts      - account files/discovery, per-account rotation, lock, account selection
  reports.test.ts       - report windows, summaries, return reasons, order-range slicing
  serverSmoke.test.ts   - server imports cleanly, every tool registers and takes `account`
  accountAdmin.test.ts  - account add/edit/rename/delete and the panel's CLI; no token ever echoed
  release.test.ts       - release consistency check and marketplace pinning
  desktopExtension.test.ts - /jumia-desktop: detection, download, messages (fake fetch, temp dirs)
hooks/
  hooks.json, register.tsx - the /jumia-accounts panel and /jumia-desktop command (Claude Code
                       plugin hooks API, early access)
types/
  index.d.ts         - the panel's state contract (holds no secrets)
scripts/
  release-check.ts, pin-marketplace.ts - used by CI and the release workflow
  build-mcpb.ts      - builds the Claude Desktop extension (npm run build:mcpb)
mcpb/
  manifest.json      - the Claude Desktop extension's manifest (version kept equal to plugin.json)
```

Run with `node` directly (Node >= 24's native TypeScript type-stripping) -
no `dist/`, no `tsc` build step. `npm run typecheck` (a `tsc --noEmit` pass)
is separate and only checks types; it doesn't produce runnable output.
