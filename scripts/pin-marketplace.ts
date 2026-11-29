/**
 * Points the marketplace entry for this plugin at a released tag + commit:
 *
 *   node scripts/pin-marketplace.ts <tag> <40-char sha> <owner/repo>
 *
 * Run by the release workflow after a GitHub Release is published, on the
 * default branch. From then on a fresh `claude plugin install` (or update)
 * gets exactly the released code, not whatever is on main. Both `ref` and
 * `sha` are set; Claude Code checks out `sha` when both are present, so a
 * moved tag can't change what users install.
 *
 * The source is an HTTPS `url`, not `{"source": "github"}`: Claude Code clones
 * a `github` source over SSH (git@github.com), which fails for anyone without
 * a GitHub SSH key (confirmed with 0.3.0: "Permission denied (publickey)").
 */
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const [tag, sha, repo] = process.argv.slice(2);
if (!tag || !/^[0-9a-f]{40}$/.test(sha ?? "") || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) {
  console.error("Usage: node scripts/pin-marketplace.ts <tag> <40-char lowercase sha> <owner/repo>");
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = path.join(ROOT, ".claude-plugin", "marketplace.json");
const plugin = JSON.parse(readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
const marketplace = JSON.parse(readFileSync(file, "utf8"));

const entry = (marketplace.plugins ?? []).find((p: { name: string }) => p.name === plugin.name);
if (!entry) {
  console.error(`marketplace.json has no entry named ${plugin.name}`);
  process.exit(1);
}
entry.source = { source: "url", url: `https://github.com/${repo}.git`, ref: tag, sha };

writeFileSync(file, `${JSON.stringify(marketplace, null, 2)}\n`);
console.log(`Pinned ${plugin.name} to https://github.com/${repo}.git @ ${tag} (${sha}).`);
