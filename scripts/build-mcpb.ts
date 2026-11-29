/**
 * Builds the Claude Desktop extension: dist/jumia-vendor-mcp-<version>.mcpb
 *
 *   node scripts/build-mcpb.ts            (npm run build:mcpb)
 *
 * Claude Desktop doesn't run Claude Code plugins; its supported way to add a
 * local MCP server is a Desktop Extension (.mcpb). This stages exactly what
 * the server needs - mcpb/manifest.json, src/, package.json, LICENSE and
 * production node_modules - into build/mcpb/, then packs it with the mcpb CLI
 * (run through npx at a pinned version, so it isn't a plugin dependency that
 * Claude Code would install for every user).
 *
 * The manifest's version must equal plugin.json's (release-check enforces it);
 * this script refuses to build otherwise rather than silently rewriting it.
 */
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STAGE = path.join(ROOT, "build", "mcpb");
const DIST = path.join(ROOT, "dist");
const readJson = (rel: string) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));

const plugin = readJson(".claude-plugin/plugin.json");
const pkg = readJson("package.json");
const manifest = readJson("mcpb/manifest.json");
if (manifest.version !== plugin.version) {
  console.error(`mcpb/manifest.json version ${manifest.version} != plugin.json version ${plugin.version}`);
  process.exit(1);
}

// npm/npx are .cmd shims on Windows, which only start through a shell; there
// the command goes as one quoted string (our arguments are fixed paths/flags).
const isWindows = process.platform === "win32";
const run = (cmd: string, args: string[], cwd: string) => {
  if (!isWindows) {
    execFileSync(cmd, args, { cwd, stdio: "inherit" });
    return;
  }
  const line = [cmd, ...args].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
  execSync(line, { cwd, stdio: "inherit" });
};

rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
cpSync(path.join(ROOT, "src"), path.join(STAGE, "src"), { recursive: true });
cpSync(path.join(ROOT, "LICENSE"), path.join(STAGE, "LICENSE"));
cpSync(path.join(ROOT, "mcpb", "manifest.json"), path.join(STAGE, "manifest.json"));
// The server reads its version from package.json; only runtime dependencies go in.
writeFileSync(
  path.join(STAGE, "package.json"),
  `${JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: pkg.type, license: pkg.license, dependencies: pkg.dependencies }, null, 2)}\n`,
);
cpSync(path.join(ROOT, "package-lock.json"), path.join(STAGE, "package-lock.json"));

console.log("Installing production dependencies into build/mcpb ...");
run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], STAGE);
rmSync(path.join(STAGE, "package-lock.json"));

mkdirSync(DIST, { recursive: true });
const out = path.join(DIST, `${pkg.name}-${pkg.version}.mcpb`);
if (existsSync(out)) rmSync(out);
console.log("Packing ...");
run("npx", ["--yes", MCPB_CLI, "pack", STAGE, out], ROOT);
console.log(`Built ${path.relative(ROOT, out)}`);
