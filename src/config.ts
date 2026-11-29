/**
 * Configuration for the Jumia Vendor Center MCP server.
 *
 * Credentials (Client Id, Refresh Token) come from per-user files, not a
 * project-local .env - see credentials.ts for the layout. Several Vendor
 * Center accounts can be configured at once; each is an "account" with a
 * short name (e.g. "alpha", "beta"):
 *
 *   - every <config dir>/accounts/<name>.json is an account named <name>
 *     (create one with `node src/setup.ts --account <name>`);
 *   - the original <config dir>/credentials.json, if present, is the account
 *     "default" (unless accounts/default.json also exists, which wins);
 *   - JUMIA_CLIENT_ID + JUMIA_REFRESH_TOKEN (real env vars, or the Claude
 *     Code plugin's `/plugin configure` fields, which are passed through as
 *     exactly these env vars) seed the account named JUMIA_ACCOUNT_NAME, or
 *     "default" if that's unset.
 *
 * An env seed never blindly beats a stored token: if the stored file for
 * that account holds the SAME Client Id, its refresh token is the newer one
 * (it's rewritten on every rotation), so auth.ts uses it. If the Client Id
 * differs - i.e. someone configured a different application/account - the
 * env values win and overwrite that file on the first refresh. (0.2.0 always
 * preferred the stored file, which silently ignored newly configured
 * credentials.)
 *
 * Everything else below is a plain, non-secret environment variable shared
 * by every account; there is no .env file support at all:
 *   JUMIA_CONFIG_DIR      - defaults to ~/.config/jumia-vendor-mcp
 *   JUMIA_ACCOUNT_NAME    - account the env-var credentials belong to (default "default")
 *   JUMIA_AUTH_BASE_URL   - defaults to https://vendor-api.jumia.com
 *   JUMIA_API_BASE_URL    - defaults to https://vendor-api.jumia.com
 *   JUMIA_SHOP_ID         - default shopId used by tools that need one and
 *                           aren't given one explicitly
 *   JUMIA_AUDIT_LOG       - path to the JSONL audit log of write actions
 *                           (default: ./data/audit.log); one file for all
 *                           accounts, each entry tagged with its account
 *   JUMIA_RATE_LIMIT_RPM  - requests/minute cap per account (default: 200, per the docs)
 *   JUMIA_RATE_LIMIT_RPS  - requests/second cap per account (default: 4, per the docs)
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  accountCredentialsPath,
  assertValidAccountName,
  DEFAULT_ACCOUNT,
  readCredentials as defaultReadCredentials,
  legacyCredentialsPath,
  listAccountFiles,
} from "./credentials.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function env(name: string, fallback?: string): string | undefined {
  const val = process.env[name]?.trim();
  // An unfilled plugin userConfig field may arrive as its literal
  // "${user_config.x}" placeholder rather than empty - treat it as unset.
  if (!val || /^\$\{[^}]*\}$/.test(val)) return fallback;
  return val;
}

export interface Settings {
  readonly clientId: string;
  readonly refreshToken: string;
  readonly authBaseUrl: string;
  readonly apiBaseUrl: string;
  readonly defaultShopId: string | undefined;
  readonly auditLogPath: string;
  readonly rateLimitRpm: number;
  readonly rateLimitRps: number;
  /** Account this settings object belongs to (undefined only for the legacy single-account loadSettings()). */
  readonly accountName?: string;
  /** File the account's rotated refresh token is persisted to. */
  readonly credentialsPath?: string;
}

export interface LoadSettingsDeps {
  readCredentials: typeof defaultReadCredentials;
}

function sharedSettings() {
  return {
    authBaseUrl: env("JUMIA_AUTH_BASE_URL", "https://vendor-api.jumia.com") as string,
    apiBaseUrl: env("JUMIA_API_BASE_URL", "https://vendor-api.jumia.com") as string,
    defaultShopId: env("JUMIA_SHOP_ID"),
    auditLogPath: env("JUMIA_AUDIT_LOG", path.join(PROJECT_ROOT, "data", "audit.log")) as string,
    rateLimitRpm: Number(env("JUMIA_RATE_LIMIT_RPM", "200")),
    rateLimitRps: Number(env("JUMIA_RATE_LIMIT_RPS", "4")),
  };
}

function missingCredentialsError(missing: string[], accountName?: string): Error {
  const which = accountName ? ` for account "${accountName}"` : "";
  return new Error(
    `Missing required credential(s)${which}: ${missing.join(", ")}. Either run \`/plugin configure ` +
      "jumia-vendor-mcp\` inside a Claude Code session and fill in the Client Id / Refresh Token fields " +
      "(if installed as a Claude Code plugin), or run `node src/setup.ts --account <name>` in a terminal to " +
      "store them in your home directory instead - see credentials.ts. Never commit or paste the real values anywhere.",
  );
}

/**
 * Single-account settings, exactly as in 0.2.0: env vars override the legacy
 * credentials.json. Kept for callers/tests that predate multiple accounts;
 * the server itself uses discoverAccounts() + loadAccountSettings().
 */
export async function loadSettings(deps: LoadSettingsDeps = { readCredentials: defaultReadCredentials }): Promise<Settings> {
  const stored = (await deps.readCredentials()) ?? undefined;
  const clientId = env("JUMIA_CLIENT_ID") ?? stored?.client_id;
  const refreshToken = env("JUMIA_REFRESH_TOKEN") ?? stored?.refresh_token;

  const missing = [
    ["JUMIA_CLIENT_ID", clientId],
    ["JUMIA_REFRESH_TOKEN", refreshToken],
  ]
    .filter(([, val]) => !val)
    .map(([name]) => name as string);
  if (missing.length > 0) throw missingCredentialsError(missing);

  return Object.freeze({ clientId: clientId as string, refreshToken: refreshToken as string, ...sharedSettings() });
}

export type AccountSource = "file" | "legacy" | "env";

export interface AccountSpec {
  name: string;
  /** Where this account's refresh token is read from and rotated into. */
  credentialsPath: string;
  source: AccountSource;
  /** Client Id + refresh token from env vars / plugin config, if they target this account. */
  seed?: { clientId: string; refreshToken: string };
}

export interface DiscoverAccountsDeps {
  listAccountFiles: typeof listAccountFiles;
  readCredentials: typeof defaultReadCredentials;
}

/**
 * Every account currently configured, sorted by name. Cheap (a directory
 * listing plus at most one small file read), so the server calls it on each
 * tool call - an account added with setup.ts shows up without a restart.
 */
export async function discoverAccounts(
  deps: DiscoverAccountsDeps = { listAccountFiles, readCredentials: defaultReadCredentials },
): Promise<AccountSpec[]> {
  const specs = new Map<string, AccountSpec>();
  for (const name of await deps.listAccountFiles()) {
    specs.set(name, { name, credentialsPath: accountCredentialsPath(name), source: "file" });
  }

  const legacyPath = legacyCredentialsPath();
  if (!specs.has(DEFAULT_ACCOUNT) && (await deps.readCredentials(legacyPath))) {
    specs.set(DEFAULT_ACCOUNT, { name: DEFAULT_ACCOUNT, credentialsPath: legacyPath, source: "legacy" });
  }

  const envClientId = env("JUMIA_CLIENT_ID");
  const envRefreshToken = env("JUMIA_REFRESH_TOKEN");
  if (envClientId && envRefreshToken) {
    const name = env("JUMIA_ACCOUNT_NAME", DEFAULT_ACCOUNT) as string;
    assertValidAccountName(name);
    const seed = { clientId: envClientId, refreshToken: envRefreshToken };
    const existing = specs.get(name);
    if (existing) {
      existing.seed = seed;
    } else {
      // A brand-new "default" keeps living in the legacy file, so a plain
      // single-account install behaves exactly as before.
      const credentialsPath = name === DEFAULT_ACCOUNT ? legacyPath : accountCredentialsPath(name);
      specs.set(name, { name, credentialsPath, source: "env", seed });
    }
  }

  return Array.from(specs.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/** Settings for one account. The token actually used is decided by auth.ts (stored vs seed, see module doc). */
export async function loadAccountSettings(
  spec: AccountSpec,
  deps: LoadSettingsDeps = { readCredentials: defaultReadCredentials },
): Promise<Settings> {
  const stored = await deps.readCredentials(spec.credentialsPath);
  const clientId = spec.seed?.clientId ?? stored?.client_id;
  const refreshToken = spec.seed?.refreshToken ?? stored?.refresh_token;
  const missing = [
    ["Client Id", clientId],
    ["Refresh Token", refreshToken],
  ]
    .filter(([, val]) => !val)
    .map(([name]) => name as string);
  if (missing.length > 0) throw missingCredentialsError(missing, spec.name);

  return Object.freeze({
    clientId: clientId as string,
    refreshToken: refreshToken as string,
    accountName: spec.name,
    credentialsPath: spec.credentialsPath,
    ...sharedSettings(),
  });
}
