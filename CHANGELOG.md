# Changelog

Each release is a git tag `jumia-vendor-mcp--v<version>` (made by
`claude plugin tag`), with the matching section below as its GitHub Release
notes. See "Releasing" in docs/DEVELOPMENT.md.

## [0.4.1]

### Changed
- **`daily-briefing` prompt** now includes delivery tables (To Pack + Ready to
  Ship) with a Source column that cross-references undamaged returns — shows
  Reuse or Buy per item so the seller knows what to pick up vs purchase.
- **`fulfillment-pipeline` prompt** updated with the same Source column and
  reusable vs damaged return split.
- Server instructions document the "items for delivery today/tomorrow" workflow.

## [0.4.0]

### Added
- **MCP resources**: `docs://workflows` (8 operational workflow guides) and
  `docs://api-reference` (API limitations, field reference) — readable by any
  MCP client for context without tool calls.
- **MCP prompts**: 8 template prompts (`daily-briefing`, `restock-check`,
  `returns-analysis`, `fulfillment-pipeline`, `payout-check`, `stock-coverage`,
  `catalog-audit`, `weekly-report`) — invokable by any MCP client.
- **`daily_briefing`**: morning overview in one call — today vs yesterday
  orders, fulfillment pipeline, urgent orders (>2 days), payout totals.
- **`restock_check`**: stock health in one call — out-of-stock items, low-stock
  with days-until-zero burn rate, return hotspots.
- **`stock_coverage`**: per-SKU shortfall for all pending orders in one call.
- **`catalog_audit`**: combined scan — dead listings, duplicates, content
  quality, pricing issues, missing images.
- `docs/WORKFLOWS.md` — 8 step-by-step operational workflows.

### Fixed
- **Schema portability**: `additionalProperties: {}` → `true` and
  `type: ["string","null"]` → `anyOf` branches, fixing warnings in MCP
  Inspector and compatibility with Gemini / OpenAPI-subset clients.

### Changed
- Server instructions expanded for multi-client onboarding (aggregate tool
  routing, efficiency tips, resource/prompt pointers).

## [0.3.5]

### Added
- **`payout_report`**: weekly payout statements per shop and combined
  (`account: "all"`) - item revenue, shipping fees, fees, refunds and fees on
  refunds, other revenue, subsidies, payout, paid or not - with totals per
  currency split into paid, unpaid and zero-payout weeks. Built on the public
  payout-statement API, which gives weekly totals only (no per-order lines).

### Changed
- **Claude Code: shops are added only through `/jumia-accounts` → Add account.**
  The plugin's `/plugin configure` fields (Client Id, Refresh Token, Account
  name) are removed, along with the README's "only one shop" fallback.
  Accounts already saved (`~/.config/jumia-vendor-mcp/`) keep working;
  credentials entered only in `/plugin configure` and never used are no longer
  read - add them with Add account.

## [0.3.4]

### Changed
- **The Claude Desktop extension has no settings fields any more.** It uses
  the accounts already set up on the computer (`~/.config/jumia-vendor-mcp/`),
  added with `/jumia-accounts` in Claude Code or `node src/setup.ts --account
  <name>` - which, for Claude Desktop only, can be run from the extension's
  folder (Developer > Extensions > Open Extensions Folder). Removes the
  one-account Client Id / Refresh Token / Account name fields.

## [0.3.3]

### Added
- **`/jumia-desktop`** in Claude Code: sets up the Claude Desktop side from a
  Claude Code install. It downloads the Claude Desktop extension matching the
  installed plugin version into Downloads, opens the folder, and says the one
  step left (Claude Desktop > Settings > Extensions > Install Extension). It
  skips the download when Claude Desktop already has that version
  (`/jumia-desktop force` downloads anyway) and warns about an old hand-added
  `jumia-vendor-center` entry in `claude_desktop_config.json`. It never changes
  Claude Desktop's own files.

## [0.3.2]

### Added
- **Claude Desktop extension.** Every GitHub Release now includes
  `jumia-vendor-mcp-<version>.mcpb`: download it and install it in Claude
  Desktop (Settings > Extensions) - no clone, `npm install` or config editing.
  It uses the accounts already set up on the computer
  (`~/.config/jumia-vendor-mcp/`), or one account entered in its optional
  fields. `npm run build:mcpb` builds it locally; CI builds it on every change.

### Changed
- The release check also requires `mcpb/manifest.json`'s version to match.

## [0.3.1]

### Added
- **Accounts panel** - `/jumia-accounts` opens a panel listing every account
  (1. alpha, 2. beta, ...). Select one to edit its name, shop label, Client Id or
  refresh token, test its login, or delete it; "+ Add account" adds one. What
  you type there is handled by the plugin itself and never sent to Claude; the
  token is saved only to that account's file and never shown again.
  (Uses Claude Code's plugin hooks API, early access; `setup.ts --account`
  remains the terminal alternative.)

### Fixed
- `claude plugin update` / install failed with "git@github.com: Permission
  denied (publickey)" for anyone without a GitHub SSH key: the release
  workflow now pins the marketplace entry as an HTTPS `url` source instead of
  `github` (which Claude Code clones over SSH).

## [0.3.0]

### Added
- **Multiple Vendor Center accounts in one server.** Each account has its own
  credentials file (`node src/setup.ts --account <name>`), token, rate limiter
  and catalog cache. Every tool takes an `account` argument: optional with one
  account, required with several (no default, so nothing lands on the wrong
  shop). A `shop_id` from another account is rejected; write results and audit
  entries name the account.
- `list_accounts`: configured accounts, their shops, and whether each login works.
- `orders_report`, `returns_report`, `pending_shipments`: server-side summaries
  per account and combined (`account: "all"`), with return reasons and amounts,
  orders still to pack, and a flag for Jumia bulk status updates.
- `setup.ts --account`, `--label`, `--list`; plugin option "Account name".
- Release workflow: CI (tests, typecheck, strict plugin validation, release
  consistency check) and tag-driven GitHub Releases.

### Fixed
- Newly configured credentials (`/plugin configure` or env vars) were ignored
  whenever an older credentials file existed. The stored token is now only
  preferred when it belongs to the same Client Id, with a fallback to the
  configured token if it is rejected.
- Token refreshes are locked per credentials file across processes, so several
  Claude Code sessions don't spend the same refresh token at once.
- Order reports page in 30-day slices: `GET /orders` with only `createdAfter`
  silently stops ~91 days later.

### Changed
- Licensed under MIT (`LICENSE`, `license` in plugin.json and package.json).
- README: separate install and configuration guides for GitHub installs,
  local clones (development) and other MCP clients.
- npm dependencies are pinned to exact versions so Claude Code installs them
  automatically into each version's plugin cache.

## [0.2.0]

### Added
- Variant-fragment detection and merge-payload building
  (`find_variant_fragments`, `merge_variant_fragments`).
- Content-policy pre-check (`check_content_policy`), also run automatically by
  `create_products` / `update_products`.
- `deactivate_products` zeroes stock before setting INACTIVE.
