# Development

For working on the plugin itself, or running the server in an MCP client other than Claude Code and Claude Desktop. **To install and use it, see the [README](../README.md).**

## About the code

An MCP server for Jumia's Vendor Center API (GPM catalog + GOP orders), built
against the OpenAPI spec published at
`https://vendorcenter.jumia.com/api-docs/openapi.yaml` (fetched 2026-09-05).
Implemented in TypeScript, run directly by Node (no build step).

It exposes the catalog/order operations as MCP tools, plus a few heuristic
"review list" tools (`find_outdated_products`, `find_duplicate_products`,
`find_variant_fragments`) for things the API has no native concept of - read
the [Limitations](REFERENCE.md#limitations-read-before-trusting-the-automation)
before you rely on those.

## Contents

- [Install from a local clone (development)](#install-from-a-local-clone-development)
- [Other MCP clients](#other-mcp-clients)
- [Verifying it works](#verifying-it-works)
- [Releasing](#releasing)
- [Repo layout](#repo-layout)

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

`main` is protected by the "Protect main" ruleset: changes need a pull
request with the `check` CI job passing, and force-pushes and deletion are
blocked. The release workflow's marketplace pin is the one direct push: it
uses the repository's **release deploy key** (deploy key "release workflow -
marketplace pin", private half in the `RELEASE_DEPLOY_KEY` secret), the only
actor the ruleset lets bypass. If that key is removed or rotated without
updating the secret, the pin step fails after the release is created; apply
it through a pull request with
`node scripts/pin-marketplace.ts <tag> <commit sha> damurka/jumia-vendor-mcp`.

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
