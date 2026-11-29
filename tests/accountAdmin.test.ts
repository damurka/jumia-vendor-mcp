/**
 * Account management used by the accounts panel: add, edit, rename, delete,
 * and the JSON CLI the panel calls. Runs against a temp JUMIA_CONFIG_DIR; no
 * network. Also checks no refresh token ever comes back out.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { deleteAccount, listAccounts, saveAccount } from "../src/accountAdmin.ts";
import { accountCredentialsPath, legacyCredentialsPath, readCredentials, writeCredentials } from "../src/credentials.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_KEYS = ["JUMIA_CONFIG_DIR", "JUMIA_CLIENT_ID", "JUMIA_REFRESH_TOKEN", "JUMIA_ACCOUNT_NAME"];

async function withConfigDir<T>(fn: (dir: string) => Promise<T>, vars: Record<string, string> = {}): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jumia-admin-test-"));
  const original = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, { JUMIA_CONFIG_DIR: dir, ...vars });
    return await fn(dir);
  } finally {
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("add an account, then list it without its token", async () => {
  await withConfigDir(async () => {
    const saved = await saveAccount({ name: "alpha", label: "Alpha Gadgets", clientId: "client-alpha-123456", refreshToken: "secret-alpha" });
    assert.deepEqual(
      { name: saved.name, label: saved.label, clientIdTail: saved.clientIdTail, hasToken: saved.hasToken, source: saved.source },
      { name: "alpha", label: "Alpha Gadgets", clientIdTail: "...123456", hasToken: true, source: "file" },
    );
    const listed = JSON.stringify(await listAccounts());
    assert.ok(!listed.includes("secret-alpha"));
    assert.ok(!listed.includes("client-alpha-123456"));
  });
});

test("adding a name that already exists is refused", async () => {
  await withConfigDir(async () => {
    await saveAccount({ name: "alpha", clientId: "c1", refreshToken: "t1" });
    await assert.rejects(() => saveAccount({ name: "alpha", clientId: "c2", refreshToken: "t2" }), /already exists/);
  });
});

test("editing with blank token and Client Id keeps them; the label can change", async () => {
  await withConfigDir(async () => {
    await saveAccount({ name: "alpha", label: "Old", clientId: "c1", refreshToken: "t1" });
    await saveAccount({ originalName: "alpha", name: "alpha", label: "New", clientId: "", refreshToken: "" });
    const stored = await readCredentials(accountCredentialsPath("alpha"));
    assert.deepEqual([stored?.client_id, stored?.refresh_token, stored?.label], ["c1", "t1", "New"]);
  });
});

test("a blank label clears it", async () => {
  await withConfigDir(async () => {
    await saveAccount({ name: "alpha", label: "Old", clientId: "c1", refreshToken: "t1" });
    await saveAccount({ originalName: "alpha", name: "alpha", label: "" });
    assert.equal((await readCredentials(accountCredentialsPath("alpha")))?.label, undefined);
  });
});

test("changing the Client Id requires a new token", async () => {
  await withConfigDir(async () => {
    await saveAccount({ name: "alpha", clientId: "c1", refreshToken: "t1" });
    await assert.rejects(() => saveAccount({ originalName: "alpha", name: "alpha", clientId: "c2" }), /refresh token for the new Client Id/);
    await saveAccount({ originalName: "alpha", name: "alpha", clientId: "c2", refreshToken: "t2" });
    assert.equal((await readCredentials(accountCredentialsPath("alpha")))?.refresh_token, "t2");
  });
});

test("renaming moves the account to its new file", async () => {
  await withConfigDir(async () => {
    await saveAccount({ name: "alpha", clientId: "c1", refreshToken: "t1", label: "A" });
    await saveAccount({ originalName: "alpha", name: "main", clientId: "", refreshToken: "" });
    assert.deepEqual((await listAccounts()).map((a) => a.name), ["main"]);
    assert.equal((await readCredentials(accountCredentialsPath("main")))?.refresh_token, "t1");
    await assert.rejects(fs.stat(accountCredentialsPath("alpha")));
  });
});

test("editing the 0.2.0 credentials.json account keeps it in place; renaming it moves it", async () => {
  await withConfigDir(async () => {
    await writeCredentials("legacy-client", "legacy-token", legacyCredentialsPath());
    await saveAccount({ originalName: "default", name: "default", label: "Main shop" });
    assert.equal((await readCredentials(legacyCredentialsPath()))?.label, "Main shop");

    await saveAccount({ originalName: "default", name: "main" });
    assert.equal(await readCredentials(legacyCredentialsPath()), null);
    assert.equal((await readCredentials(accountCredentialsPath("main")))?.client_id, "legacy-client");
  });
});

test("invalid names are refused", async () => {
  await withConfigDir(async () => {
    await assert.rejects(() => saveAccount({ name: "All", clientId: "c", refreshToken: "t" }), /Invalid account name/);
    await assert.rejects(() => saveAccount({ name: "all", clientId: "c", refreshToken: "t" }), /Invalid account name/);
  });
});

test("delete removes the account's file, and says if /plugin configure still sets it", async () => {
  await withConfigDir(async () => {
    await saveAccount({ name: "alpha", clientId: "c1", refreshToken: "t1" });
    assert.deepEqual(await deleteAccount("alpha"), { deleted: "alpha", stillInPluginConfig: false });
    assert.deepEqual(await listAccounts(), []);
    await assert.rejects(() => deleteAccount("alpha"), /does not exist/);
  });
  await withConfigDir(
    async () => {
      const result = await deleteAccount("default");
      assert.equal(result.stillInPluginConfig, true);
    },
    { JUMIA_CLIENT_ID: "env-client", JUMIA_REFRESH_TOKEN: "env-token" },
  );
});

function cli(dir: string, request: unknown): { ok: boolean; [k: string]: unknown } & { raw: string } {
  const r = spawnSync(process.execPath, [path.join(ROOT, "src/accounts-cli.ts")], {
    input: JSON.stringify(request),
    encoding: "utf8",
    env: { ...process.env, JUMIA_CONFIG_DIR: dir, JUMIA_CLIENT_ID: "", JUMIA_REFRESH_TOKEN: "" },
  });
  return { ...JSON.parse(r.stdout), raw: r.stdout };
}

test("accounts CLI: save, list, delete over stdin, never echoing the token", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jumia-cli-test-"));
  try {
    const saved = cli(dir, { op: "save", name: "beta", label: "Beta Accessories", clientId: "client-beta-abcdef", refreshToken: "very-secret-token" });
    assert.equal(saved.ok, true);
    assert.ok(!saved.raw.includes("very-secret-token"));

    const listed = cli(dir, { op: "list" });
    assert.equal(listed.ok, true);
    assert.deepEqual((listed.accounts as Array<{ name: string }>).map((a) => a.name), ["beta"]);
    assert.ok(!listed.raw.includes("very-secret-token"));

    assert.equal(cli(dir, { op: "delete", name: "beta" }).ok, true);
    const bad = cli(dir, { op: "nope" });
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /Unknown op/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
