/**
 * OAuth2 token management for a Self Authorization Vendor Center application.
 *
 * Per the Vendor Center docs (Step-by-Step Authentication):
 *
 * - Self Authorization apps only ever use grant_type=refresh_token.
 * - Every successful call to POST /token returns a NEW refresh_token, which
 *   replaces the one that was sent. If you keep reusing the original token
 *   instead of the newest one, it eventually expires and the integration
 *   stops authenticating.
 * - Token lifetimes (expires_in, refresh_expires_in) are not fixed - always
 *   read them from the response instead of hardcoding a duration.
 *
 * This module never logs or prints the token values themselves.
 */
import type { Settings } from "./config.ts";
import {
  readCredentials as defaultReadCredentials,
  withCredentialsLock as defaultWithCredentialsLock,
  writeCredentials as defaultWriteCredentials,
} from "./credentials.ts";
import { Mutex } from "./util/mutex.ts";

export class AuthError extends Error {
  readonly statusCode: number | undefined;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

interface TokenState {
  accessToken: string;
  expiresAt: number; // ms epoch, safety margin already applied
  refreshToken: string;
}

export interface TokenManagerDeps {
  readCredentials: typeof defaultReadCredentials;
  writeCredentials: typeof defaultWriteCredentials;
  fetchFn: typeof fetch;
  /** Cross-process lock around the credentials file; only used when settings.credentialsPath is set. */
  withLock: typeof defaultWithCredentialsLock;
}

const DEFAULT_DEPS: TokenManagerDeps = {
  readCredentials: defaultReadCredentials,
  writeCredentials: defaultWriteCredentials,
  fetchFn: fetch,
  withLock: defaultWithCredentialsLock,
};

/**
 * Holds the current Access Token / Refresh Token pair for one Self
 * Authorization application, refreshing and rotating as needed.
 *
 * Safe for concurrent use from multiple async tool calls: refreshes are
 * serialized behind a Mutex so two requests never race to spend the same
 * refresh_token (which would invalidate one of them, since it's rotated on
 * every use).
 */
export class TokenManager {
  // Refresh this many ms before the access token's stated expiry, to
  // absorb clock skew and in-flight request latency.
  private static readonly SAFETY_MARGIN_MS = 60_000;

  private readonly settings: Settings;
  private readonly deps: TokenManagerDeps;
  private readonly lock = new Mutex();
  private state: TokenState | null = null;

  constructor(settings: Settings, deps: Partial<TokenManagerDeps> = {}) {
    this.settings = settings;
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  /** Return a currently-valid Access Token, refreshing if needed. */
  async getAccessToken(): Promise<string> {
    if (this.state && Date.now() < this.state.expiresAt) {
      return this.state.accessToken;
    }
    return this.lock.runExclusive(async () => {
      // Re-check after acquiring the lock: another call may have already
      // refreshed while we were waiting.
      if (this.state && Date.now() < this.state.expiresAt) {
        return this.state.accessToken;
      }
      return this.refresh();
    });
  }

  /**
   * Refresh tokens to try, best first:
   *   1. the stored file's token, but ONLY if the file belongs to the same
   *      Client Id - it holds whatever the last rotation wrote, possibly by
   *      another process since we last looked;
   *   2. the token this process rotated to last time;
   *   3. settings.refreshToken - the seed from env vars / plugin config, or
   *      the file's value at startup.
   * A file for a different Client Id is ignored: that means someone
   * configured a different application, and its token can't work for ours.
   */
  private async candidateRefreshTokens(): Promise<string[]> {
    const stored = await this.deps.readCredentials(this.settings.credentialsPath);
    const storedToken = stored && stored.client_id === this.settings.clientId ? stored.refresh_token : undefined;
    const ordered = [storedToken, this.state?.refreshToken, this.settings.refreshToken];
    return ordered.filter((t, i): t is string => !!t && ordered.indexOf(t) === i);
  }

  private async persistRefreshToken(refreshToken: string): Promise<void> {
    // Losing a rotated refresh token means losing the ability to
    // authenticate at all until a human generates a fresh one in Vendor
    // Center - always persist immediately.
    await this.deps.writeCredentials(this.settings.clientId, refreshToken, this.settings.credentialsPath);
  }

  private async refresh(): Promise<string> {
    // Serialise across processes too, not just within this one: two server
    // processes spending the same refresh token at once would invalidate
    // one of them if Jumia rotates it.
    const credentialsPath = this.settings.credentialsPath;
    if (credentialsPath) {
      return this.deps.withLock(credentialsPath, () => this.refreshUnlocked());
    }
    return this.refreshUnlocked();
  }

  private async refreshUnlocked(): Promise<string> {
    const candidates = await this.candidateRefreshTokens();
    let lastError: AuthError | undefined;
    for (const candidate of candidates) {
      try {
        return await this.exchange(candidate);
      } catch (e) {
        // 400/401 means "this refresh token is no good" - try the next
        // candidate. Anything else (network, 5xx) is not the token's fault.
        if (e instanceof AuthError && (e.statusCode === 400 || e.statusCode === 401)) {
          lastError = e;
          continue;
        }
        throw e;
      }
    }
    throw lastError ?? new AuthError(`No refresh token available for client ${this.settings.clientId}.`);
  }

  private async exchange(refreshToken: string): Promise<string> {
    const resp = await this.deps.fetchFn(`${this.settings.authBaseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.settings.clientId,
        refresh_token: refreshToken,
      }),
    });

    if (!resp.ok) {
      const body = await safeJson(resp);
      const account = this.settings.accountName ? ` (account "${this.settings.accountName}")` : "";
      throw new AuthError(
        `Token refresh failed${account} with HTTP ${resp.status}: ${body.error ?? "?"} - ` +
          `${body.error_description ?? (await safeText(resp))}. ` +
          "See the troubleshooting table in Step-by-Step Authentication: a 400 invalid_grant usually means " +
          "the refresh token was already used/rotated elsewhere or has expired and a new one must be " +
          "generated in Vendor Center.",
        resp.status,
      );
    }

    const body = await resp.json();
    const newRefreshToken: string = body.refresh_token ?? refreshToken;

    this.state = {
      accessToken: body.access_token,
      expiresAt: Date.now() + Math.max((body.expires_in ?? 0) * 1000 - TokenManager.SAFETY_MARGIN_MS, 5000),
      refreshToken: newRefreshToken,
    };
    // Always persist immediately, before returning: losing a rotated
    // refresh token means losing the ability to authenticate at all until
    // a human generates a fresh one in Vendor Center.
    await this.persistRefreshToken(newRefreshToken);
    return this.state.accessToken;
  }
}

async function safeJson(resp: Response): Promise<Record<string, unknown>> {
  try {
    return await resp.clone().json();
  } catch {
    return {};
  }
}

async function safeText(resp: Response): Promise<string> {
  try {
    return (await resp.text()).slice(0, 200);
  } catch {
    return "";
  }
}
