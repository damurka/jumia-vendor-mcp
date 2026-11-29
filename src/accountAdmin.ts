/**
 * Add / edit / rename / delete / test Vendor Center accounts.
 *
 * Shared by the accounts panel (hooks/register.tsx, through accounts-cli.ts)
 * and usable from tests. Refresh tokens come in only as arguments and are
 * never returned: listings show the last characters of the Client Id and
 * whether a token is stored, nothing more.
 */
import { promises as fs } from "node:fs";

import { TokenManager } from "./auth.ts";
import { VendorApiClient } from "./client.ts";
import { type AccountSpec, discoverAccounts, loadAccountSettings } from "./config.ts";
import {
  accountCredentialsPath,
  assertValidAccountName,
  readCredentials,
  withCredentialsLock,
  writeCredentials,
} from "./credentials.ts";
import { VendorApiHttp } from "./http.ts";

export interface AccountSummary {
  name: string;
  label: string | null;
  /** Where the account comes from: its own file, the 0.2.0 credentials.json, or only environment variables. */
  source: AccountSpec["source"];
  credentialsPath: string;
  clientIdTail: string | null;
  hasToken: boolean;
  /** Credentials are also set by environment variables; deleting the file doesn't remove those. */
  setInPluginConfig: boolean;
}

export interface AdminDeps {
  discover: typeof discoverAccounts;
}

const DEFAULT_DEPS: AdminDeps = { discover: discoverAccounts };

function tail(value: string | undefined): string | null {
  return value ? `...${value.slice(-6)}` : null;
}

export async function listAccounts(deps: AdminDeps = DEFAULT_DEPS): Promise<AccountSummary[]> {
  const specs = await deps.discover();
  return Promise.all(
    specs.map(async (spec) => {
      const stored = await readCredentials(spec.credentialsPath);
      return {
        name: spec.name,
        label: stored?.label ?? null,
        source: spec.source,
        credentialsPath: spec.credentialsPath,
        clientIdTail: tail(stored?.client_id ?? spec.seed?.clientId),
        hasToken: !!(stored?.refresh_token ?? spec.seed?.refreshToken),
        setInPluginConfig: !!spec.seed,
      };
    }),
  );
}

export interface SaveRequest {
  /** The account being edited; absent when adding a new one. */
  originalName?: string;
  name: string;
  label?: string;
  /** Blank keeps the stored value. */
  clientId?: string;
  /** Blank keeps the stored token (only allowed while the Client Id is unchanged). */
  refreshToken?: string;
}

async function removeFile(credentialsPath: string): Promise<void> {
  await withCredentialsLock(credentialsPath, () => fs.rm(credentialsPath, { force: true }));
}

/** Creates, updates or renames an account. Returns the saved account's summary. */
export async function saveAccount(req: SaveRequest, deps: AdminDeps = DEFAULT_DEPS): Promise<AccountSummary> {
  const name = req.name.trim();
  assertValidAccountName(name);
  const specs = await deps.discover();
  const byName = new Map(specs.map((s) => [s.name, s]));

  const original = req.originalName ? byName.get(req.originalName) : undefined;
  if (req.originalName && !original) throw new Error(`Account "${req.originalName}" no longer exists.`);
  if (!original && byName.has(name)) {
    throw new Error(`An account named "${name}" already exists - select it in the list to edit it.`);
  }
  const renaming = !!original && original.name !== name;
  if (renaming && byName.has(name)) throw new Error(`An account named "${name}" already exists.`);

  const stored = original ? await readCredentials(original.credentialsPath) : null;
  const previousClientId = stored?.client_id ?? original?.seed?.clientId;
  const previousToken = stored?.refresh_token ?? original?.seed?.refreshToken;

  const clientId = req.clientId?.trim() || previousClientId;
  if (!clientId) throw new Error("Enter the Client Id.");
  const clientChanged = !!previousClientId && clientId !== previousClientId;
  const refreshToken = req.refreshToken?.trim() || (clientChanged ? undefined : previousToken);
  if (!refreshToken) {
    throw new Error(clientChanged ? "The Client Id changed - enter the refresh token for the new Client Id too." : "Enter the refresh token.");
  }
  const label = req.label === undefined ? (stored?.label ?? undefined) : req.label.trim() || undefined;

  // Editing in place keeps the account's file (incl. the legacy credentials.json);
  // a new or renamed account gets accounts/<name>.json.
  const target = original && !renaming ? original.credentialsPath : accountCredentialsPath(name);
  await withCredentialsLock(target, async () => {
    await writeCredentials(clientId, refreshToken, target, {});
    // writeCredentials keeps an existing label when none is given; set or clear it explicitly.
    const saved = await readCredentials(target);
    if (saved && (saved.label ?? undefined) !== label) {
      const { label: _old, ...rest } = saved;
      await fs.writeFile(target, JSON.stringify(label ? { ...rest, label } : rest));
    }
  });
  if (renaming && original && original.source !== "env") await removeFile(original.credentialsPath);

  const summary = (await listAccounts(deps)).find((a) => a.name === name);
  if (!summary) throw new Error(`Saved, but account "${name}" was not found afterwards.`);
  return summary;
}

export async function deleteAccount(name: string, deps: AdminDeps = DEFAULT_DEPS): Promise<{ deleted: string; stillInPluginConfig: boolean }> {
  const spec = (await deps.discover()).find((s) => s.name === name);
  if (!spec) throw new Error(`Account "${name}" does not exist.`);
  if (spec.source !== "env") await removeFile(spec.credentialsPath);
  return { deleted: name, stillInPluginConfig: !!spec.seed };
}

/** Logs in with the account's stored credentials and returns its shop names. */
export async function testAccount(name: string, deps: AdminDeps = DEFAULT_DEPS): Promise<{ account: string; shops: string[] }> {
  const spec = (await deps.discover()).find((s) => s.name === name);
  if (!spec) throw new Error(`Account "${name}" does not exist.`);
  const settings = await loadAccountSettings(spec);
  const http = new VendorApiHttp(settings.apiBaseUrl, new TokenManager(settings), { maxRetries: 1 });
  const shops = await new VendorApiClient(http).getShops();
  return { account: name, shops: shops.map((s) => String(s.name)) };
}
