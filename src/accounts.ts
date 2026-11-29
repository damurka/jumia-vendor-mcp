/**
 * Several Vendor Center accounts in one server process.
 *
 * Each configured account (see config.ts's discoverAccounts) gets its own
 * lazily-built context: its own TokenManager (and credentials file), HTTP
 * client with its own rate limiter, catalog cache, and audit tagging. A
 * broken login on one account never stops the others from being used.
 *
 * Which account a tool call runs against is decided by resolve():
 *   - exactly one account configured -> `account` may be omitted (0.2.0 behaviour);
 *   - several accounts -> `account` is required. There is deliberately no
 *     silent default, so nothing can land on the wrong shop by accident;
 *   - "all" (or a comma-separated list) is accepted only by tools that opt in
 *     (the read-only report tools). Write tools always take exactly one.
 */
import { ALL_ACCOUNTS } from "./credentials.ts";
import type { AccountSpec } from "./config.ts";
import type { AuditLog } from "./audit.ts";
import type { VendorApiClient } from "./client.ts";
import type { Settings } from "./config.ts";
import type { JsonRecord } from "./heuristics.ts";
import type { InternalApi } from "./internal.ts";

export interface AccountContext {
  name: string;
  settings: Settings;
  client: VendorApiClient;
  audit: AuditLog;
  /** Shops this account can see (GET /shops), fetched once and cached. */
  shops(): Promise<JsonRecord[]>;
  /** EXPERIMENTAL (experimental branch only): internal Vendor Center portal APIs. */
  internal?: InternalApi;
}

export type ContextFactory = (spec: AccountSpec) => Promise<AccountContext>;

export class AccountSelectionError extends Error {}

interface CachedContext {
  key: string;
  ctx: Promise<AccountContext>;
}

function specKey(spec: AccountSpec): string {
  return JSON.stringify([spec.credentialsPath, spec.seed?.clientId ?? null, spec.seed?.refreshToken ?? null]);
}

export class AccountRegistry {
  private readonly discover: () => Promise<AccountSpec[]>;
  private readonly factory: ContextFactory;
  private readonly contexts = new Map<string, CachedContext>();

  constructor(discover: () => Promise<AccountSpec[]>, factory: ContextFactory) {
    this.discover = discover;
    this.factory = factory;
  }

  /** Every configured account, re-read each time so newly added accounts appear without a restart. */
  specs(): Promise<AccountSpec[]> {
    return this.discover();
  }

  /**
   * Turn a tool call's `account` argument into the account name(s) to run against.
   * Throws AccountSelectionError with a message meant to be read by the caller.
   */
  async resolve(requested: string | undefined, options: { allowMultiple: boolean }): Promise<string[]> {
    const names = (await this.specs()).map((s) => s.name);
    if (names.length === 0) {
      throw new AccountSelectionError(
        "No Jumia Vendor Center account is configured. Run `node src/setup.ts --account <name>` in the " +
          "plugin's directory, or fill in `/plugin configure jumia-vendor-mcp`.",
      );
    }
    const listed = names.map((n) => `"${n}"`).join(", ");
    const requestedTrimmed = requested?.trim();

    if (!requestedTrimmed) {
      if (names.length === 1) return names;
      throw new AccountSelectionError(
        `${names.length} Jumia accounts are configured (${listed}). Pass \`account\` with one of them` +
          (options.allowMultiple ? `, or "${ALL_ACCOUNTS}"` : "") +
          " - there is no default when more than one account exists.",
      );
    }

    if (requestedTrimmed === ALL_ACCOUNTS) {
      if (!options.allowMultiple) {
        throw new AccountSelectionError(
          `account "${ALL_ACCOUNTS}" is only accepted by the report tools. This tool works on exactly one ` +
            `account - pass one of ${listed}.`,
        );
      }
      return names;
    }

    const wanted = requestedTrimmed.split(",").map((s) => s.trim()).filter(Boolean);
    if (wanted.length > 1 && !options.allowMultiple) {
      throw new AccountSelectionError(`This tool works on exactly one account - pass one of ${listed}.`);
    }
    const unknown = wanted.filter((w) => !names.includes(w));
    if (unknown.length > 0) {
      throw new AccountSelectionError(`Unknown account ${unknown.map((u) => `"${u}"`).join(", ")}. Configured accounts: ${listed}.`);
    }
    return Array.from(new Set(wanted));
  }

  /** The context for one account, built on first use and rebuilt if its credentials source changed. */
  async get(name: string): Promise<AccountContext> {
    const spec = (await this.specs()).find((s) => s.name === name);
    if (!spec) throw new AccountSelectionError(`Unknown account "${name}".`);
    const key = specKey(spec);
    const cached = this.contexts.get(name);
    if (cached && cached.key === key) return cached.ctx;

    const ctx = this.factory(spec);
    this.contexts.set(name, { key, ctx });
    // Don't keep a failed build around - the next call should retry (e.g.
    // after the user fixes the credentials file).
    ctx.catch(() => {
      if (this.contexts.get(name)?.ctx === ctx) this.contexts.delete(name);
    });
    return ctx;
  }
}

/** Memoise an account's shop list; a failed fetch is not cached. */
export function cachedShops(fetchShops: () => Promise<JsonRecord[]>): () => Promise<JsonRecord[]> {
  let pending: Promise<JsonRecord[]> | undefined;
  return () => {
    if (!pending) {
      pending = fetchShops();
      pending.catch(() => {
        pending = undefined;
      });
    }
    return pending;
  };
}

/** Throws unless `shopId` is one of the account's shops - guards against acting on another account's shop. */
export async function assertShopInAccount(ctx: AccountContext, shopId: string): Promise<void> {
  const shops = await ctx.shops();
  if (shops.some((s) => s.id === shopId)) return;
  const known = shops.map((s) => `${s.name} (${s.id})`).join(", ") || "none";
  throw new AccountSelectionError(
    `Shop ${shopId} does not belong to account "${ctx.name}" (its shops: ${known}). Check the account name.`,
  );
}

export interface PerAccountResult<T> {
  account: string;
  shops?: Array<{ id: string; name: string }>;
  ok: boolean;
  value?: T;
  error?: string;
}

/**
 * Run `fn` for every named account in parallel. One account failing (bad
 * login, API error) is reported in its own entry instead of failing the rest.
 */
export async function runForAccounts<T>(
  registry: AccountRegistry,
  names: string[],
  fn: (ctx: AccountContext) => Promise<T>,
): Promise<PerAccountResult<T>[]> {
  return Promise.all(
    names.map(async (account): Promise<PerAccountResult<T>> => {
      try {
        const ctx = await registry.get(account);
        const shops = (await ctx.shops()).map((s) => ({ id: String(s.id), name: String(s.name) }));
        return { account, shops, ok: true, value: await fn(ctx) };
      } catch (e) {
        return { account, ok: false, error: (e as Error).message };
      }
    }),
  );
}
