/**
 * Per-user credential storage, Firebase-CLI style.
 *
 * Firebase's CLI stores its OAuth refresh token in a JSON file under the
 * user's home directory (~/.config/configstore/firebase-tools.json) - never
 * in the project being worked on, so it can't be accidentally committed.
 *
 * This module is the same pattern, extended to several Vendor Center
 * accounts (one Self Authorization application each):
 *
 *   <config dir>/accounts/<name>.json   - one file per named account
 *   <config dir>/credentials.json       - the original single-account file,
 *                                         still read as the account "default"
 *
 * <config dir> is ~/.config/jumia-vendor-mcp unless JUMIA_CONFIG_DIR is set
 * (tests point it at a temp directory). Every file lives outside any project
 * directory, and each account's rotated refresh token is written only to its
 * own file, so two accounts can never overwrite each other's login.
 */
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Lowercase letters, digits, "-" and "_"; must start with a letter or digit; max 32 chars. */
export const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Account name that means "every configured account" in report tools - never a real account. */
export const ALL_ACCOUNTS = "all";

/** The account the single-account setup (credentials.json, /plugin configure) maps to. */
export const DEFAULT_ACCOUNT = "default";

export function configDir(): string {
  return process.env.JUMIA_CONFIG_DIR || path.join(os.homedir(), ".config", "jumia-vendor-mcp");
}

/** The original single-account file. A function so JUMIA_CONFIG_DIR is honoured at call time. */
export function legacyCredentialsPath(): string {
  return path.join(configDir(), "credentials.json");
}

export function accountsDir(): string {
  return path.join(configDir(), "accounts");
}

export function accountCredentialsPath(name: string): string {
  assertValidAccountName(name);
  return path.join(accountsDir(), `${name}.json`);
}

/** Backwards-compatible export: the legacy single-account path at import time. */
export const CREDENTIALS_PATH = legacyCredentialsPath();

export function isValidAccountName(name: string): boolean {
  return ACCOUNT_NAME_PATTERN.test(name) && name !== ALL_ACCOUNTS;
}

export function assertValidAccountName(name: string): void {
  if (!isValidAccountName(name)) {
    throw new Error(
      `Invalid account name ${JSON.stringify(name)}: use lowercase letters, digits, "-" or "_" ` +
        `(max 32 characters, starting with a letter or digit), and not "${ALL_ACCOUNTS}".`,
    );
  }
}

export interface Credentials {
  client_id: string;
  refresh_token: string;
  saved_at: number;
  /** Optional human label, e.g. the shop name. Informational only. */
  label?: string;
}

export async function readCredentials(credentialsPath: string = legacyCredentialsPath()): Promise<Credentials | null> {
  let raw: string;
  try {
    raw = await fs.readFile(credentialsPath, "utf8");
  } catch {
    return null;
  }
  let data: Partial<Credentials>;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data.client_id || !data.refresh_token) {
    return null;
  }
  return data as Credentials;
}

export async function writeCredentials(
  clientId: string,
  refreshToken: string,
  credentialsPath: string = legacyCredentialsPath(),
  extra: { label?: string } = {},
): Promise<void> {
  await fs.mkdir(path.dirname(credentialsPath), { recursive: true });
  // Keep an existing label unless a new one is given - token rotation calls
  // this without a label and must not wipe it.
  const label = extra.label ?? (await readCredentials(credentialsPath))?.label;
  const tmp = `${credentialsPath}.${process.pid}.tmp`;
  const payload: Credentials = { client_id: clientId, refresh_token: refreshToken, saved_at: Date.now() / 1000 };
  if (label) payload.label = label;
  await fs.writeFile(tmp, JSON.stringify(payload));
  await fs.rename(tmp, credentialsPath);
  try {
    await fs.chmod(credentialsPath, 0o600); // owner read/write only - best-effort
  } catch {
    // Not all platforms/filesystems support this; not fatal.
  }
}

/** Names of the accounts that have a file under accountsDir(), sorted. Invalid file names are ignored. */
export async function listAccountFiles(): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(accountsDir());
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .filter(isValidAccountName)
    .sort();
}

/**
 * Cross-process lock around one credentials file, so two server processes
 * (e.g. two Claude Code sessions) never spend the same refresh token at once.
 * Uses an exclusive-create lock file next to the credentials file; a lock
 * older than `staleMs` is assumed to belong to a crashed process and removed.
 */
export async function withCredentialsLock<T>(
  credentialsPath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number; pollMs?: number } = {},
): Promise<T> {
  const lockPath = `${credentialsPath}.lock`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const staleMs = options.staleMs ?? 30_000;
  const pollMs = options.pollMs ?? 100;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  const started = Date.now();
  for (;;) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(`${process.pid} ${new Date().toISOString()}`);
      await handle.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue; // lock vanished between open and stat - just retry
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${lockPath}. If no other jumia-vendor-mcp process is ` +
            "refreshing a token right now, delete that file and retry.",
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(lockPath, { force: true });
  }
}
