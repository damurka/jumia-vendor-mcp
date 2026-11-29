# Jumia Vendor Center for Claude

> **Experimental branch.** This branch adds unofficial internal-API tools and is never released or merged to `main` - read [EXPERIMENTAL.md](EXPERIMENTAL.md). For the supported plugin, use the [`main` branch](https://github.com/damurka/jumia-vendor-mcp).

Manage your Jumia Vendor Center shops by talking to Claude: see what was
delivered, failed or returned and why, what's waiting to be packed, update
products, prices and stock - for one shop or several at once.

It works in **Claude Code** (as a plugin) and in the **Claude Desktop** app
(as an extension). Both use the same shop logins, kept on your computer.

![Claude Code and Claude Desktop both use the shop accounts stored on your computer to reach Jumia Vendor Center](docs/images/overview.svg)

## Contents

- [What you need](#what-you-need)
- [Get your Vendor Center credentials](#get-your-vendor-center-credentials)
- [Claude Code](#claude-code)
- [Claude Desktop app](#claude-desktop-app)
- [Check that it works](#check-that-it-works)
- [Using several shops](#using-several-shops)
- [Troubleshooting](#troubleshooting)
- [More documentation](#more-documentation)

## What you need

- **[Node.js 24 or newer](https://nodejs.org/)** installed on your computer.
- **Claude Code**, and/or the **Claude Desktop** app.
- A **Jumia Vendor Center** login for each shop you want to manage.

## Get your Vendor Center credentials

Do this once for **each shop**, signed in to that shop's Vendor Center:

1. Go to **Settings → Applications → Create Application** and choose
   **Self Authorization**.
2. Copy the application's **Client Id**.
3. Click **Generate Token** and copy the **Refresh Token**.

Keep the token private, like a password. You'll paste it into the account
panel below - never into a chat with Claude.

> Each shop needs its own application, created while signed in to *that*
> shop. An application created under one shop's login only ever reaches that
> shop.

## Claude Code

### Install

In a terminal:

```bash
claude plugin marketplace add damurka/jumia-vendor-mcp
claude plugin install jumia-vendor-mcp@jumia-vendor-mcp
```

Then restart Claude Code (or run `/reload-plugins` in a session). Claude Code
installs everything the plugin needs; there's nothing else to set up.

### Add your shops

In a Claude Code session, run:

```
/jumia-accounts
```

![The /jumia-accounts panel: a numbered list of accounts, and one account opened with Name, Shop label, Client Id and Refresh token fields and Save, Test login, Delete and Back buttons](docs/images/accounts-panel.svg)

*Illustration of the panel.*

1. Choose **+ Add account** (or press `a`).
2. Fill in:

   | Field | What to enter |
   |---|---|
   | **Name** | a short name you'll use to refer to the shop, e.g. `shop-one` (lowercase, no spaces) |
   | **Shop label** | optional, e.g. the shop's name |
   | **Client Id** | from Vendor Center (above) |
   | **Refresh token** | from Vendor Center (above) |

3. **Save**, then **Test login** - it shows the shop this login reaches.
   Make sure it's the shop you expect.
4. Repeat for each shop.

To change a shop later, run `/jumia-accounts`, select it (or press its
number), edit and **Save**. Leave Client Id or token blank to keep what's
stored. **Delete** removes it (you'll be asked to confirm).

What you type in the panel is handled by the plugin itself: it is never sent
to Claude, and a saved token is never shown again. The token is visible
while you type it.

The first time, Claude Code asks whether to turn on the plugin's panel -
choose to turn it on.

<details>
<summary>Only one shop, or the panel doesn't appear?</summary>

- **`/plugin configure jumia-vendor-mcp`** - enter **Client Id** and
  **Refresh Token** (and optionally an **Account name**), save, then run
  `/reload-plugins`. This holds one shop.
- **From a terminal** - run the setup script from the installed plugin
  (find its folder with `claude mcp list`):

  ```bash
  node <plugin folder>/src/setup.ts --account shop-one --label "Shop One"
  ```

</details>

### Update

New releases install themselves if auto-update is on for this marketplace
(`/plugin` → **Marketplaces** → `jumia-vendor-mcp` → enable auto-update).
Otherwise:

```bash
claude plugin update jumia-vendor-mcp@jumia-vendor-mcp
```

then restart Claude Code. Your shops and logins are kept across updates.

## Claude Desktop app

The Claude Desktop app uses an **extension** file (`.mcpb`) published with
every [release](https://github.com/damurka/jumia-vendor-mcp/releases/latest).

### Install

**If you use Claude Code too**, run this in a Claude Code session:

```
/jumia-desktop
```

It downloads the extension that matches your plugin version into your
**Downloads** folder and opens the folder. Then do the last step below.

**Otherwise**, download `jumia-vendor-mcp-<version>.mcpb` from the
[latest release](https://github.com/damurka/jumia-vendor-mcp/releases/latest).

**Last step, in Claude Desktop:**

1. Open **Settings → Extensions → Install Extension...**
2. Pick the `.mcpb` file.
3. Claude Desktop warns that the extension is **unsigned** - that's expected
   for a self-published extension. Continue.

### Set up your shops

The extension has nothing to fill in: it uses the shops already set up on
this computer (stored in `~/.config/jumia-vendor-mcp/`).

- **Using Claude Code too?** Add and edit shops with `/jumia-accounts` there
  (see [Add your shops](#add-your-shops)). Claude Desktop uses the same shops,
  and changes apply to both.
- **Only Claude Desktop?** Add each shop with the setup script that comes in
  the extension:
  1. In Claude Desktop, open **Developer → Extensions → Open Extensions
     Folder**, then the `jumia-vendor-mcp` folder inside it.
  2. Open a terminal in that folder and run, once per shop:
     ```
     node src/setup.ts --account shop1 --label "My shop"
     ```
     It asks for the shop's **Client Id** and **Refresh Token** (see
     [Get your Vendor Center credentials](#get-your-vendor-center-credentials)),
     checks them and saves them. `node src/setup.ts --list` shows your shops.
  3. Restart Claude Desktop, or turn the extension off and on.

### Update

Claude Desktop doesn't update this extension by itself. After a new
release, run `/jumia-desktop` again in Claude Code (it tells you if Claude
Desktop is already up to date), or download the new `.mcpb` from the
release page, and install it the same way. Your shops are kept.

## Check that it works

Ask Claude:

- *"List my Jumia accounts"* - each shop should show **login OK** and the
  right shop name.
- *"Orders report for this week"*
- *"What's waiting to be packed?"*
- *"Returns this month with reasons"*
- *"Payout statements for all accounts since October"* - weekly revenue, fees,
  refunds and payouts, and what is still unpaid

## Using several shops

When more than one shop is set up, say which shop you mean -
*"pending shipments for shop-one"*. Claude won't guess, so nothing is packed
or changed in the wrong shop.

Reports can cover every shop at once: *"orders report for all shops this
week"* gives a section per shop and combined totals.

## Troubleshooting

| Problem | What to do |
|---|---|
| Claude doesn't see the Jumia tools | Check Node.js 24+ is installed (`node --version`), then restart Claude Code / Claude Desktop. In Claude Code, `claude mcp list` shows whether `jumia-vendor-center` is connected. |
| *Test login* shows the wrong shop | The Client Id and token were created under another shop's login. Sign in to the right shop's Vendor Center, create its own application and token, and update the account. |
| A login stops working | Generate a new Refresh Token in that shop's Vendor Center and enter it in `/jumia-accounts`. |
| The `/jumia-accounts` panel doesn't open | Use `/plugin configure` or the setup script (see *Only one shop, or the panel doesn't appear?* above). |
| Claude Desktop runs two copies | Remove any old `jumia-vendor-center` entry from `claude_desktop_config.json` - `/jumia-desktop` tells you if there is one. |

## More documentation

- **[Reference](docs/REFERENCE.md)** - every tool, how accounts are chosen,
  configuration settings, and the limits of Jumia's API.
- **[Development](docs/DEVELOPMENT.md)** - running from a local clone
  (development mode), other MCP clients, tests, releasing, code layout.
- **[Changelog](CHANGELOG.md)** - what changed in each release.

## License

[MIT](LICENSE)
