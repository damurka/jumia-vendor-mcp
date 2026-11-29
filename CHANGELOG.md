# Changelog

Each release is a git tag `jumia-vendor-mcp--v<version>` (made by
`claude plugin tag`), with the matching section below as its GitHub Release
notes. See "Releasing" in README.md.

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
