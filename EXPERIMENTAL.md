# Experimental branch

> **This branch is not a release and is never merged into `main`.** It adds
> tools that call **internal, undocumented** Vendor Center APIs - the ones the
> Vendor Center website uses for its own pages. Jumia does not publish or
> support them for sellers' programs; using them may be outside what Jumia
> permits, and they can change, be refused or disappear at any time.

## What it adds

All read-only, and each tool's description starts with **EXPERIMENTAL, UNOFFICIAL**:

| Tool | Internal endpoint | What it returns |
|---|---|---|
| `experimental_account_statement` | `GET https://api-vcs-services.jumia.com/api/transactions/{shopId}/account-statements/{statementId}?currency=local` | one statement's transaction lines, as on the portal's Account Statements page |
| `experimental_promotion_revenue` | `GET https://api-promotion-services.jumia.com/api/productPromotionKpi/getProductRevenue/{shopId}?days=&businessClientCode=` | total sales from promotions, average before the campaign, uplift (7 / 30 / 90 days) |
| `experimental_promotion_products` | `GET https://api-promotion-services.jumia.com/api/productPromotionKpi/getAllProductKpis/{shopId}?size=&days=` | top promoted products: page views, items sold, revenue |

`statement_id` is the id at the end of the portal's statement page URL
(`vendorcenter.jumia.com/account-statements/<id>`).

## Known gaps

- **Not tested against the live service.** The endpoints were read from the
  portal's own network requests; whether they accept this plugin's token (the
  Self Authorization application's) rather than only a logged-in browser
  session is unknown. If they don't, every call fails with 401/403 - by
  design there is no option to use a browser session.
- **Not found yet:** the account-statement list, the campaign list and any
  refunds endpoint. Refunds per week are in the public `payout_report`.
- Response shapes are unknown; the tools return the API's JSON as is.

## Installing it (local only)

The experimental build is **never published** - no tags, no GitHub releases,
no release channel. Install it from a local copy of this branch. It has its own
identity, so it sits next to the stable plugin without colliding:

| | Stable | Experimental (local) |
|---|---|---|
| Plugin / marketplace | `jumia-vendor-mcp` | `jumia-vendor-mcp-experimental` |
| Claude Code commands | `/jumia-accounts`, `/jumia-desktop` | `/jumia-x-accounts`, `/jumia-x-desktop` |
| Claude Desktop extension | Jumia Vendor Center | Jumia Vendor Center (Experimental), built locally |

Use a separate folder for it (a git worktree), so switching branches in your
working copy never changes what is installed:

```bash
git clone https://github.com/damurka/jumia-vendor-mcp.git
cd jumia-vendor-mcp
git worktree add ../jumia-vendor-mcp-experimental experimental
cd ../jumia-vendor-mcp-experimental && npm install
claude plugin marketplace add "$(pwd)"
claude plugin install jumia-vendor-mcp-experimental@jumia-vendor-mcp-experimental
```

Then `/reload-plugins`. Both plugins use the same shops
(`~/.config/jumia-vendor-mcp/`). With both enabled Claude sees every tool
twice - switch with `claude plugin disable` / `enable`
(`jumia-vendor-mcp@jumia-vendor-mcp` or
`jumia-vendor-mcp-experimental@jumia-vendor-mcp-experimental`).

To update it: `git pull` in that folder, then `/reload-plugins` - a local
marketplace is read from the folder itself.

For Claude Desktop, `/jumia-x-desktop` builds the experimental extension from
that folder (`npm run build:mcpb`) and opens it, ready to install.

## Safeguards

- Version `0.3.6-experimental.1`: never confused with a release, and newer
  than the 0.3.5 release it is built on.
- `npm run release:check -- --tag ...` refuses experimental versions, so the
  release workflow fails if this branch is ever tagged.
- Its own plugin, marketplace, command and extension names
  (`node scripts/experimental-identity.ts`), so it never replaces or collides
  with the stable install.
- Keep it current with `git merge main`, then run
  `node scripts/experimental-identity.ts` and commit; never merge it the other
  way. `node scripts/experimental-identity.ts --check` verifies it.
