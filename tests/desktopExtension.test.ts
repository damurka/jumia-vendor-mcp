/**
 * /jumia-desktop: finding what Claude Desktop already has, downloading the
 * matching extension, and the message shown. Temp folders and a fake fetch;
 * no network, and Claude Desktop's real folders are never touched.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
  assetUrl,
  defaultPaths,
  describeResult,
  findConfigEntry,
  findInstalledExtensions,
  prepareDesktopExtension,
} from "../src/desktopExtension.ts";

const REPO = "https://github.com/damurka/jumia-vendor-mcp";
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);

async function tempPaths() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "jumia-desktop-test-"));
  return { desktopDir: path.join(root, "Claude"), downloadsDir: path.join(root, "Downloads") };
}

async function installExtension(desktopDir: string, folder: string, manifest: Record<string, unknown>) {
  const dir = path.join(desktopDir, "Claude Extensions", folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
}

function fakeFetch(body: Buffer, status = 200) {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    return new Response(status === 200 ? new Uint8Array(body) : "not found", { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("asset URL points at the release tag for that version", () => {
  assert.equal(
    assetUrl(`${REPO}.git`, "jumia-vendor-mcp", "0.3.3"),
    `${REPO}/releases/download/jumia-vendor-mcp--v0.3.3/jumia-vendor-mcp-0.3.3.mcpb`,
  );
});

test("Claude Desktop's folder per platform", () => {
  assert.equal(defaultPaths("win32", { APPDATA: "C:\\Users\\x\\AppData\\Roaming" }).desktopDir, path.join("C:\\Users\\x\\AppData\\Roaming", "Claude"));
  assert.match(defaultPaths("darwin", {}).desktopDir, /Application Support[\\/]Claude$/);
  assert.match(defaultPaths("linux", {}).desktopDir, /\.config[\\/]Claude$/);
});

test("finds installed Jumia extensions and ignores others", async () => {
  const paths = await tempPaths();
  await installExtension(paths.desktopDir, "ant.dir.jumia", { name: "jumia-vendor-mcp", version: "0.3.2" });
  await installExtension(paths.desktopDir, "other", { name: "something-else", version: "1.0.0" });
  await fs.mkdir(path.join(paths.desktopDir, "Claude Extensions", "broken"), { recursive: true });
  assert.deepEqual(
    (await findInstalledExtensions(paths.desktopDir, "jumia-vendor-mcp")).map((e) => e.version),
    ["0.3.2"],
  );
  assert.deepEqual(await findInstalledExtensions(path.join(paths.desktopDir, "missing"), "jumia-vendor-mcp"), []);
});

test("spots an old hand-added server entry in claude_desktop_config.json", async () => {
  const paths = await tempPaths();
  await fs.mkdir(paths.desktopDir, { recursive: true });
  await fs.writeFile(
    path.join(paths.desktopDir, "claude_desktop_config.json"),
    JSON.stringify({ mcpServers: { "jumia-vendor-center": { command: "node", args: ["/old/src/server.ts"] } } }),
  );
  assert.match((await findConfigEntry(paths.desktopDir, "jumia-vendor-center")) ?? "", /old/);
  assert.equal(await findConfigEntry(paths.desktopDir, "nope"), null);
});

test("downloads the matching version into Downloads and explains the last step", async () => {
  const paths = await tempPaths();
  const { fn, calls } = fakeFetch(ZIP);
  const r = await prepareDesktopExtension({ name: "jumia-vendor-mcp", version: "0.3.3", repoUrl: REPO, paths, fetchFn: fn });
  assert.deepEqual(calls, [`${REPO}/releases/download/jumia-vendor-mcp--v0.3.3/jumia-vendor-mcp-0.3.3.mcpb`]);
  assert.equal(r.file, path.join(paths.downloadsDir, "jumia-vendor-mcp-0.3.3.mcpb"));
  assert.deepEqual(await fs.readFile(r.file!), ZIP);
  const text = describeResult(r);
  assert.match(text, /Settings > Extensions > Install Extension/);
  assert.match(text, /0\.3\.3/);
});

test("skips the download when Claude Desktop already has this version, unless forced", async () => {
  const paths = await tempPaths();
  await installExtension(paths.desktopDir, "jumia", { name: "jumia-vendor-mcp", version: "0.3.3" });
  const { fn, calls } = fakeFetch(ZIP);
  const r = await prepareDesktopExtension({ name: "jumia-vendor-mcp", version: "0.3.3", repoUrl: REPO, paths, fetchFn: fn });
  assert.equal(r.upToDate, true);
  assert.equal(r.file, null);
  assert.deepEqual(calls, []);
  assert.match(describeResult(r), /already has .* 0\.3\.3/);

  const forced = await prepareDesktopExtension({ name: "jumia-vendor-mcp", version: "0.3.3", repoUrl: REPO, paths, force: true, fetchFn: fn });
  assert.ok(forced.file);
});

test("an older installed version is mentioned and the new one downloaded", async () => {
  const paths = await tempPaths();
  await installExtension(paths.desktopDir, "jumia", { name: "jumia-vendor-mcp", version: "0.3.2" });
  const r = await prepareDesktopExtension({ name: "jumia-vendor-mcp", version: "0.3.3", repoUrl: REPO, paths, fetchFn: fakeFetch(ZIP).fn });
  assert.ok(r.file);
  assert.match(describeResult(r), /has version 0\.3\.2; downloaded .* 0\.3\.3/);
});

test("a missing release or a non-extension download is a clear error, and nothing is written", async () => {
  const paths = await tempPaths();
  await assert.rejects(
    () => prepareDesktopExtension({ name: "jumia-vendor-mcp", version: "9.9.9", repoUrl: REPO, paths, fetchFn: fakeFetch(ZIP, 404).fn }),
    /No Claude Desktop extension is published for version 9\.9\.9/,
  );
  await assert.rejects(
    () => prepareDesktopExtension({ name: "jumia-vendor-mcp", version: "0.3.3", repoUrl: REPO, paths, fetchFn: fakeFetch(Buffer.from("<html>")).fn }),
    /not an extension file/,
  );
  await assert.rejects(fs.readdir(paths.downloadsDir).then((f) => (f.length ? f : Promise.reject(new Error("empty")))));
});
