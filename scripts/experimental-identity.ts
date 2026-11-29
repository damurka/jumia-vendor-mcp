/**
 * Gives the experimental branch its own identity, so it installs locally next
 * to the stable plugin without colliding. Idempotent - run it after every
 * `git merge main` into experimental:
 *
 *   node scripts/experimental-identity.ts          # apply
 *   node scripts/experimental-identity.ts --check  # verify only (exit 1 if not applied)
 *
 * Experimental is LOCAL ONLY: no tags, no GitHub releases, no release channel.
 * (release-check refuses to tag any experimental version.)
 */
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STABLE = "jumia-vendor-mcp";
const NAME = "jumia-vendor-mcp-experimental";
const check = process.argv.includes("--check");
const problems: string[] = [];

function edit(rel: string, fn: (text: string) => string): void {
  const file = path.join(ROOT, rel);
  const before = readFileSync(file, "utf8");
  const after = fn(before);
  if (after === before) return;
  if (check) problems.push(`${rel} does not have the experimental identity`);
  else writeFileSync(file, after);
}

function editJson(rel: string, fn: (json: any) => void): void {
  edit(rel, (text) => {
    const json = JSON.parse(text);
    fn(json);
    const out = `${JSON.stringify(json, null, 2)}\n`;
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(json) ? text : out;
  });
}

editJson(".claude-plugin/plugin.json", (p) => {
  p.name = NAME;
  p.description = "EXPERIMENTAL (local only): Jumia Vendor Center tools plus unofficial internal-API tools";
});
editJson(".claude-plugin/marketplace.json", (m) => {
  m.name = NAME;
  m.description = "EXPERIMENTAL, local only - not a release. Adds unofficial internal Vendor Center API tools.";
  for (const p of m.plugins ?? []) {
    if (p.name === STABLE || p.name === NAME) {
      p.name = NAME;
      p.source = "./";
      p.description = "EXPERIMENTAL, local only - adds unofficial internal Vendor Center API tools.";
    }
  }
});
editJson("mcpb/manifest.json", (m) => {
  m.name = NAME;
  m.display_name = "Jumia Vendor Center (Experimental)";
});

const replacements: Array<[RegExp, string]> = [
  [/plugin: 'jumia-vendor-mcp'(?=[,\s}])/g, `plugin: '${NAME}'`],
  [/'jumia-vendor-mcp': \{/g, `'${NAME}': {`],
  [/'jumia-accounts'/g, "'jumia-x-accounts'"],
  [/'jumia-desktop'/g, "'jumia-x-desktop'"],
  [/title: 'Jumia accounts'/g, "title: 'Jumia accounts (experimental)'"],
];
for (const rel of ["hooks/register.tsx", "types/index.d.ts"]) {
  edit(rel, (text) => replacements.reduce((t, [re, to]) => t.replace(re, to), text));
}

if (check && problems.length > 0) {
  console.error(`Experimental identity missing:\n${problems.map((p) => `  - ${p}`).join("\n")}\nRun: node scripts/experimental-identity.ts`);
  process.exit(1);
}
console.log(check ? `Experimental identity OK (${NAME}).` : `Applied experimental identity (${NAME}).`);
