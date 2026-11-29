/**
 * Multiple-account support: credential storage, account discovery, token
 * selection/rotation per account, the cross-process lock, and the rules for
 * which account a tool call runs against. Everything runs against a temp
 * JUMIA_CONFIG_DIR - no real credentials file or network is touched.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { AccountRegistry, AccountSelectionError, assertShopInAccount, cachedShops, runForAccounts, type AccountContext } from "../src/accounts.ts";
import { TokenManager } from "../src/auth.ts";
import { discoverAccounts, loadAccountSettings, type AccountSpec, type Settings } from "../src/config.ts";
import {
  accountCredentialsPath,
  isValidAccountName,
  legacyCredentialsPath,
  listAccountFiles,
  readCredentials,
  withCredentialsLock,
  writeCredentials,
} from "../src/credentials.ts";

const ENV_KEYS = ["JUMIA_CONFIG_DIR", "JUMIA_CLIENT_ID", "JUMIA_REFRESH_TOKEN", "JUMIA_ACCOUNT_NAME"];

/** Fresh temp config dir and a clean credential environment for the duration of fn. */
async function withConfigDir<T>(vars: Record<string, string | undefined>, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jumia-mcp-test-"));
  const original: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) original[key] = process.env[key];
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.JUMIA_CONFIG_DIR = dir;
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn(dir);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function tokenResponse(accessToken: string, refreshToken?: string): Response {
  return new Response(JSON.stringify({ access_token: accessToken, expires_in: 3600, refresh_token: refreshToken }), { status: 200 });
}

function settingsFor(overrides: Partial<Settings>): Settings {
  return Object.freeze({
    clientId: "cid",
    refreshToken: "seed",
    authBaseUrl: "https://example.invalid",
    apiBaseUrl: "https://example.invalid",
    defaultShopId: undefined,
    auditLogPath: "/tmp/does-not-matter.log",
    rateLimitRpm: 200,
    rateLimitRps: 4,
    ...overrides,
  });
}

// ----------------------------------------------------------------------
// Credential storage
// ----------------------------------------------------------------------

test("account names: lowercase slug, not 'all'", () => {
  for (const ok of ["alpha", "beta", "shop-2", "a_b", "x1"]) assert.ok(isValidAccountName(ok), ok);
  for (const bad of ["", "all", "AC", "-alpha", "a b", "../x", "a".repeat(33)]) assert.ok(!isValidAccountName(bad), bad);
});

test("each account has its own file, and listAccountFiles finds only valid ones", async () => {
  await withConfigDir({}, async (dir) => {
    await writeCredentials("client-alpha", "tok-alpha", accountCredentialsPath("alpha"), { label: "Alpha" });
    await writeCredentials("client-beta", "tok-beta", accountCredentialsPath("beta"));
    await fs.writeFile(path.join(dir, "accounts", "Bad Name.json"), "{}");
    await fs.writeFile(path.join(dir, "accounts", "notes.txt"), "x");

    assert.deepEqual(await listAccountFiles(), ["alpha", "beta"]);
    assert.equal((await readCredentials(accountCredentialsPath("alpha")))?.refresh_token, "tok-alpha");
    assert.equal((await readCredentials(accountCredentialsPath("beta")))?.refresh_token, "tok-beta");
  });
});

test("rotating a token keeps the account's label", async () => {
  await withConfigDir({}, async () => {
    const p = accountCredentialsPath("alpha");
    await writeCredentials("client-alpha", "tok-1", p, { label: "Alpha Gadgets" });
    await writeCredentials("client-alpha", "tok-2", p);
    const stored = await readCredentials(p);
    assert.equal(stored?.refresh_token, "tok-2");
    assert.equal(stored?.label, "Alpha Gadgets");
  });
});

// ----------------------------------------------------------------------
// Discovery
// ----------------------------------------------------------------------

test("the legacy credentials.json is the account 'default'", async () => {
  await withConfigDir({}, async () => {
    await writeCredentials("client-legacy", "tok", legacyCredentialsPath());
    await writeCredentials("client-alpha", "tok", accountCredentialsPath("alpha"));
    const specs = await discoverAccounts();
    assert.deepEqual(
      specs.map((s) => [s.name, s.source]),
      [
        ["alpha", "file"],
        ["default", "legacy"],
      ],
    );
  });
});

test("accounts/default.json wins over the legacy file", async () => {
  await withConfigDir({}, async () => {
    await writeCredentials("client-legacy", "tok", legacyCredentialsPath());
    await writeCredentials("client-new", "tok", accountCredentialsPath("default"));
    const specs = await discoverAccounts();
    assert.equal(specs.length, 1);
    assert.equal(specs[0].credentialsPath, accountCredentialsPath("default"));
  });
});

test("env credentials seed the named account, or 'default'", async () => {
  await withConfigDir({ JUMIA_CLIENT_ID: "env-client", JUMIA_REFRESH_TOKEN: "env-tok" }, async () => {
    const specs = await discoverAccounts();
    assert.equal(specs.length, 1);
    assert.equal(specs[0].name, "default");
    assert.equal(specs[0].credentialsPath, legacyCredentialsPath());
    assert.deepEqual(specs[0].seed, { clientId: "env-client", refreshToken: "env-tok" });
  });
  await withConfigDir({ JUMIA_CLIENT_ID: "env-client", JUMIA_REFRESH_TOKEN: "env-tok", JUMIA_ACCOUNT_NAME: "alpha" }, async () => {
    await writeCredentials("client-beta", "tok", accountCredentialsPath("beta"));
    const specs = await discoverAccounts();
    assert.deepEqual(specs.map((s) => s.name), ["alpha", "beta"]);
    assert.equal(specs[0].credentialsPath, accountCredentialsPath("alpha"));
    assert.equal(specs[1].seed, undefined);
  });
});

test("an unfilled plugin placeholder counts as unset", async () => {
  await withConfigDir(
    { JUMIA_CLIENT_ID: "${user_config.client_id}", JUMIA_REFRESH_TOKEN: "${user_config.refresh_token}", JUMIA_ACCOUNT_NAME: "${user_config.account_name}" },
    async () => {
      assert.deepEqual(await discoverAccounts(), []);
    },
  );
  await withConfigDir({ JUMIA_CLIENT_ID: "c", JUMIA_REFRESH_TOKEN: "t", JUMIA_ACCOUNT_NAME: "${user_config.account_name}" }, async () => {
    assert.equal((await discoverAccounts())[0].name, "default");
  });
});

test("loadAccountSettings carries the account name and its credentials path", async () => {
  await withConfigDir({}, async () => {
    await writeCredentials("client-alpha", "tok-alpha", accountCredentialsPath("alpha"));
    const [spec] = await discoverAccounts();
    const s = await loadAccountSettings(spec);
    assert.equal(s.accountName, "alpha");
    assert.equal(s.clientId, "client-alpha");
    assert.equal(s.refreshToken, "tok-alpha");
    assert.equal(s.credentialsPath, accountCredentialsPath("alpha"));
  });
});

// ----------------------------------------------------------------------
// Token selection and rotation per account
// ----------------------------------------------------------------------

test("a stored file for a DIFFERENT client id is ignored in favour of newly configured credentials", async () => {
  await withConfigDir({}, async () => {
    const p = legacyCredentialsPath();
    await writeCredentials("old-shop-client", "old-shop-token", p);
    const used: string[] = [];
    const manager = new TokenManager(settingsFor({ clientId: "new-client", refreshToken: "new-token", credentialsPath: p }), {
      fetchFn: (async (_url: string, init?: RequestInit) => {
        used.push((init?.body as URLSearchParams).get("refresh_token") ?? "");
        return tokenResponse("at", "new-token-rotated");
      }) as unknown as typeof fetch,
    });
    await manager.getAccessToken();
    assert.deepEqual(used, ["new-token"]);
    const stored = await readCredentials(p);
    assert.equal(stored?.client_id, "new-client");
    assert.equal(stored?.refresh_token, "new-token-rotated");
  });
});

test("a stored file for the SAME client id wins (it holds the latest rotation)", async () => {
  await withConfigDir({}, async () => {
    const p = accountCredentialsPath("alpha");
    await writeCredentials("cid", "rotated-earlier", p);
    const used: string[] = [];
    const manager = new TokenManager(settingsFor({ refreshToken: "original-seed", credentialsPath: p, accountName: "alpha" }), {
      fetchFn: (async (_url: string, init?: RequestInit) => {
        used.push((init?.body as URLSearchParams).get("refresh_token") ?? "");
        return tokenResponse("at");
      }) as unknown as typeof fetch,
    });
    await manager.getAccessToken();
    assert.deepEqual(used, ["rotated-earlier"]);
  });
});

test("falls back to the configured seed when the stored token is rejected", async () => {
  await withConfigDir({}, async () => {
    const p = accountCredentialsPath("alpha");
    await writeCredentials("cid", "stale", p);
    const used: string[] = [];
    const manager = new TokenManager(settingsFor({ refreshToken: "fresh-seed", credentialsPath: p }), {
      fetchFn: (async (_url: string, init?: RequestInit) => {
        const token = (init?.body as URLSearchParams).get("refresh_token") ?? "";
        used.push(token);
        if (token === "stale") return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        return tokenResponse("at", "fresh-rotated");
      }) as unknown as typeof fetch,
    });
    assert.equal(await manager.getAccessToken(), "at");
    assert.deepEqual(used, ["stale", "fresh-seed"]);
    assert.equal((await readCredentials(p))?.refresh_token, "fresh-rotated");
  });
});

test("a 5xx from the token endpoint is not retried with other tokens", async () => {
  let calls = 0;
  const manager = new TokenManager(settingsFor({}), {
    readCredentials: async () => ({ client_id: "cid", refresh_token: "stored", saved_at: 0 }),
    writeCredentials: async () => undefined,
    fetchFn: (async () => {
      calls += 1;
      return new Response("down", { status: 503 });
    }) as unknown as typeof fetch,
  });
  await assert.rejects(() => manager.getAccessToken(), /HTTP 503/);
  assert.equal(calls, 1);
});

test("rotation for one account never touches another account's file", async () => {
  await withConfigDir({}, async () => {
    await writeCredentials("client-alpha", "alpha-1", accountCredentialsPath("alpha"));
    await writeCredentials("client-beta", "beta-1", accountCredentialsPath("beta"));
    const specs = await discoverAccounts();
    for (const spec of specs) {
      const s = await loadAccountSettings(spec);
      const manager = new TokenManager(s, {
        fetchFn: (async () => tokenResponse("at", `${spec.name}-2`)) as unknown as typeof fetch,
      });
      await manager.getAccessToken();
    }
    assert.equal((await readCredentials(accountCredentialsPath("alpha")))?.refresh_token, "alpha-2");
    assert.equal((await readCredentials(accountCredentialsPath("beta")))?.refresh_token, "beta-2");
    assert.equal((await readCredentials(accountCredentialsPath("alpha")))?.client_id, "client-alpha");
  });
});

test("token refresh runs inside the credentials lock when the account has a file", async () => {
  const locked: string[] = [];
  const manager = new TokenManager(settingsFor({ credentialsPath: "/x/alpha.json" }), {
    readCredentials: async () => null,
    writeCredentials: async () => undefined,
    withLock: async (p, fn) => {
      locked.push(p);
      return fn();
    },
    fetchFn: (async () => tokenResponse("at")) as unknown as typeof fetch,
  });
  await manager.getAccessToken();
  assert.deepEqual(locked, ["/x/alpha.json"]);
});

// ----------------------------------------------------------------------
// Cross-process lock
// ----------------------------------------------------------------------

test("withCredentialsLock serialises concurrent holders", async () => {
  await withConfigDir({}, async (dir) => {
    const p = path.join(dir, "accounts", "alpha.json");
    const events: string[] = [];
    const holder = (id: string) =>
      withCredentialsLock(
        p,
        async () => {
          events.push(`${id}-in`);
          await new Promise((r) => setTimeout(r, 30));
          events.push(`${id}-out`);
        },
        { pollMs: 5 },
      );
    await Promise.all([holder("a"), holder("b")]);
    assert.equal(events.length, 4);
    assert.ok(events[1].endsWith("-out") && events[0].slice(0, 1) === events[1].slice(0, 1), events.join(","));
    await assert.rejects(fs.stat(`${p}.lock`));
  });
});

test("withCredentialsLock clears a stale lock left by a crashed process", async () => {
  await withConfigDir({}, async (dir) => {
    const p = path.join(dir, "accounts", "alpha.json");
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(`${p}.lock`, "12345 crashed");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${p}.lock`, old, old);
    assert.equal(await withCredentialsLock(p, async () => "ran", { staleMs: 1000, pollMs: 5 }), "ran");
  });
});

// ----------------------------------------------------------------------
// Which account a call runs against
// ----------------------------------------------------------------------

function spec(name: string): AccountSpec {
  return { name, credentialsPath: `/x/${name}.json`, source: "file" };
}

function fakeContext(name: string, shops: Array<{ id: string; name: string }> = []): AccountContext {
  return {
    name,
    settings: settingsFor({ accountName: name }),
    client: {} as AccountContext["client"],
    audit: {} as AccountContext["audit"],
    shops: async () => shops,
  };
}

test("one account: `account` may be omitted", async () => {
  const registry = new AccountRegistry(async () => [spec("alpha")], async (s) => fakeContext(s.name));
  assert.deepEqual(await registry.resolve(undefined, { allowMultiple: false }), ["alpha"]);
});

test("several accounts: `account` is required, with no default", async () => {
  const registry = new AccountRegistry(async () => [spec("alpha"), spec("beta")], async (s) => fakeContext(s.name));
  await assert.rejects(() => registry.resolve(undefined, { allowMultiple: false }), (e: Error) => e instanceof AccountSelectionError && /"alpha", "beta"/.test(e.message));
  assert.deepEqual(await registry.resolve("beta", { allowMultiple: false }), ["beta"]);
});

test("'all' and lists only for tools that allow several accounts", async () => {
  const registry = new AccountRegistry(async () => [spec("alpha"), spec("beta")], async (s) => fakeContext(s.name));
  assert.deepEqual(await registry.resolve("all", { allowMultiple: true }), ["alpha", "beta"]);
  assert.deepEqual(await registry.resolve("beta, alpha", { allowMultiple: true }), ["beta", "alpha"]);
  await assert.rejects(() => registry.resolve("all", { allowMultiple: false }), /only accepted by the report tools/);
  await assert.rejects(() => registry.resolve("alpha,beta", { allowMultiple: false }), /exactly one account/);
  await assert.rejects(() => registry.resolve("nope", { allowMultiple: true }), /Unknown account "nope"/);
});

test("no accounts configured gives setup instructions", async () => {
  const registry = new AccountRegistry(async () => [], async (s) => fakeContext(s.name));
  await assert.rejects(() => registry.resolve(undefined, { allowMultiple: true }), /setup\.ts --account/);
});

test("contexts are built once per account, and a failed build is retried", async () => {
  let builds = 0;
  let fail = true;
  const registry = new AccountRegistry(
    async () => [spec("alpha")],
    async (s) => {
      builds += 1;
      if (fail) throw new Error("bad credentials");
      return fakeContext(s.name);
    },
  );
  await assert.rejects(() => registry.get("alpha"), /bad credentials/);
  fail = false;
  const a = await registry.get("alpha");
  const b = await registry.get("alpha");
  assert.equal(a, b);
  assert.equal(builds, 2);
});

test("a shop id from another account is rejected", async () => {
  const ctx = fakeContext("alpha", [{ id: "shop-alpha", name: "Alpha Gadgets" }]);
  await assertShopInAccount(ctx, "shop-alpha");
  await assert.rejects(() => assertShopInAccount(ctx, "shop-beta"), /does not belong to account "alpha".*Alpha Gadgets/);
});

test("cachedShops fetches once and retries after a failure", async () => {
  let calls = 0;
  const shops = cachedShops(async () => {
    calls += 1;
    if (calls === 1) throw new Error("network");
    return [{ id: "s" }];
  });
  await assert.rejects(shops());
  assert.deepEqual(await shops(), [{ id: "s" }]);
  await shops();
  assert.equal(calls, 2);
});

test("runForAccounts reports a failing account without failing the others", async () => {
  const registry = new AccountRegistry(
    async () => [spec("alpha"), spec("beta")],
    async (s) => {
      if (s.name === "beta") throw new Error("Token refresh failed (account \"beta\")");
      return fakeContext(s.name, [{ id: "shop-alpha", name: "Alpha" }]);
    },
  );
  const results = await runForAccounts(registry, ["alpha", "beta"], async (ctx) => `report for ${ctx.name}`);
  assert.deepEqual(results[0], { account: "alpha", shops: [{ id: "shop-alpha", name: "Alpha" }], ok: true, value: "report for alpha" });
  assert.equal(results[1].ok, false);
  assert.match(results[1].error ?? "", /beta/);
});
