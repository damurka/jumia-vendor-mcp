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

## Trying it

Load the branch for one session, without installing it:

```bash
git clone -b experimental https://github.com/damurka/jumia-vendor-mcp.git jumia-vendor-mcp-experimental
cd jumia-vendor-mcp-experimental && npm install
claude --plugin-dir "$(pwd)"
```

Disable the released plugin for that session first
(`claude plugin disable jumia-vendor-mcp@jumia-vendor-mcp`), since both
register a `jumia-vendor-center` server. Your accounts are shared; the
experimental tools only read.

## Safeguards

- Version `0.3.6-experimental.1`: never confused with a release, and newer
  than the 0.3.5 release it is built on.
- `npm run release:check -- --tag ...` refuses experimental versions, so the
  release workflow fails if this branch is ever tagged.
- This branch's `marketplace.json` installs the branch itself (`"./"`), not a
  release.
- Keep it current with `git merge main`; never merge it the other way.
