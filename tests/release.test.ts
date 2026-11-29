/**
 * Release tooling: changelog extraction, the consistency check against the
 * real repo files, and marketplace pinning (run in a temp copy).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { changelogSection } from "../scripts/release-check.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("changelogSection returns just that version's body", () => {
  const md = "# Changelog\n\n## [0.3.0]\n\n### Added\n- a\n\n## [0.2.0]\n- b\n";
  assert.equal(changelogSection(md, "0.3.0"), "### Added\n- a");
  assert.equal(changelogSection(md, "0.2.0"), "- b");
  assert.equal(changelogSection(md, "0.4.0"), null);
  assert.equal(changelogSection(md, "0.3.00"), null);
});

test("the repo as committed passes the release check", () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts/release-check.ts")], { encoding: "utf8" });
  assert.match(out, /Release check passed/);
});

test("a tag that doesn't match plugin.json's version fails the release check", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/release-check.ts"), "--tag", "v0.0.1"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /expected jumia-vendor-mcp(-experimental)?--v/);
});

test("pin-marketplace points the plugin entry at the tag and commit", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jumia-mcp-pin-"));
  cpSync(path.join(ROOT, ".claude-plugin"), path.join(dir, ".claude-plugin"), { recursive: true });
  cpSync(path.join(ROOT, "scripts"), path.join(dir, "scripts"), { recursive: true });
  const sha = "0123456789abcdef0123456789abcdef01234567";
  execFileSync(process.execPath, [path.join(dir, "scripts/pin-marketplace.ts"), "jumia-vendor-mcp--v9.9.9", sha, "damurka/jumia-vendor-mcp"]);
  const marketplace = JSON.parse(readFileSync(path.join(dir, ".claude-plugin/marketplace.json"), "utf8"));
  assert.deepEqual(marketplace.plugins[0].source, {
    source: "url",
    url: "https://github.com/damurka/jumia-vendor-mcp.git",
    ref: "jumia-vendor-mcp--v9.9.9",
    sha,
  });
  assert.equal(marketplace.plugins[0].version, undefined);

  const bad = spawnSync(process.execPath, [path.join(dir, "scripts/pin-marketplace.ts"), "t", "not-a-sha", "x/y"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
});
