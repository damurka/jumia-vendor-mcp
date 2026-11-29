/**
 * Release consistency check, run by CI on every push/PR and by the release
 * workflow on every tag.
 *
 *   node scripts/release-check.ts                      # check the working tree
 *   node scripts/release-check.ts --tag <tag>          # ...and that <tag> is this version's tag
 *   node scripts/release-check.ts --notes <file>       # ...and write this version's changelog section
 *
 * Claude Code decides whether users have an update purely from plugin.json's
 * `version`, installs each version into its own cache directory, and only
 * installs npm dependencies for a plugin whose package.json pins EXACT
 * versions and ships a v2/v3 package-lock.json. This script fails if any of
 * that would silently break a release.
 */
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel: string) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));

function parseArgs(argv: string[]): { tag?: string; notes?: string } {
  const out: { tag?: string; notes?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tag") out.tag = argv[++i];
    else if (argv[i] === "--notes") out.notes = argv[++i];
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  return out;
}

/** The body of `## [version]` in CHANGELOG.md, up to the next `## ` heading. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const heading = new RegExp(`^## \\[?${version.replace(/\./g, "\\.")}\\]?(\\s|$)`);
  const start = lines.findIndex((l) => heading.test(l));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const errors: string[] = [];

  const plugin = readJson(".claude-plugin/plugin.json");
  const marketplace = readJson(".claude-plugin/marketplace.json");
  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const version: string = plugin.version;

  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) errors.push(`plugin.json version ${JSON.stringify(version)} is not semver`);
  if (pkg.version !== version) errors.push(`package.json version ${pkg.version} != plugin.json version ${version}`);
  if (lock.version !== version || lock.packages?.[""]?.version !== version) {
    errors.push(`package-lock.json version (${lock.version} / ${lock.packages?.[""]?.version}) != ${version} - run npm install`);
  }
  if (![2, 3].includes(lock.lockfileVersion)) errors.push(`package-lock.json lockfileVersion ${lock.lockfileVersion}: Claude Code needs 2 or 3`);

  // Claude Code only auto-installs dependencies pinned to exact versions.
  for (const [name, spec] of Object.entries<string>(pkg.dependencies ?? {})) {
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(spec)) errors.push(`dependency ${name}@${spec} must be an exact version`);
    const locked = lock.packages?.[`node_modules/${name}`]?.version;
    if (locked !== spec) errors.push(`dependency ${name}: package.json says ${spec}, lockfile has ${locked}`);
  }

  // version belongs in plugin.json only - if both are set, plugin.json wins and validation warns.
  for (const entry of marketplace.plugins ?? []) {
    if (entry.name === plugin.name && entry.version !== undefined) {
      errors.push(`marketplace.json entry "${entry.name}" sets version - keep it in plugin.json only`);
    }
  }

  // The Claude Desktop extension (mcpb/manifest.json) ships with every release.
  const mcpb = readJson("mcpb/manifest.json");
  if (mcpb.version !== version) errors.push(`mcpb/manifest.json version ${mcpb.version} != plugin.json version ${version}`);

  // The experimental branch carries unofficial internal-API tools and must never be released.
  if (/experimental/i.test(version) && args.tag !== undefined) {
    errors.push(`version ${version} is from the experimental branch - experimental builds are never released`);
  }

  const expectedTag = `${plugin.name}--v${version}`;
  if (args.tag !== undefined && args.tag !== expectedTag) {
    errors.push(`tag ${args.tag} does not match this version - expected ${expectedTag}`);
  }

  const section = changelogSection(readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), version);
  if (!section) errors.push(`CHANGELOG.md has no "## [${version}]" section`);

  if (errors.length > 0) {
    console.error(`Release check failed for ${plugin.name} ${version}:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    process.exit(1);
  }
  if (args.notes) writeFileSync(args.notes, `${section}\n`);
  console.log(`Release check passed: ${plugin.name} ${version} (tag ${expectedTag}).`);
}

// Only run when executed directly, not when imported by tests.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
