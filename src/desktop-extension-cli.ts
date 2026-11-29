/**
 * `/jumia-desktop`: prepare the Claude Desktop extension matching this plugin.
 *
 *   node src/desktop-extension-cli.ts [--force] [--no-open] [--version X.Y.Z]
 *
 * Prints a human-readable result (see desktopExtension.ts). Exit code 1 on failure.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { defaultPaths, describeResult, prepareDesktopExtension, revealInFileManager } from "./desktopExtension.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const versionArg = argv.indexOf("--version");
  const version = versionArg >= 0 ? argv[versionArg + 1] : pkg.version;
  const repoUrl = "https://github.com/damurka/jumia-vendor-mcp";

  try {
    const result = await prepareDesktopExtension({
      name: pkg.name,
      version,
      repoUrl,
      paths: defaultPaths(),
      force: argv.includes("--force"),
    });
    if (result.file && !argv.includes("--no-open")) revealInFileManager(result.file);
    console.log(describeResult(result));
  } catch (e) {
    console.log(`Could not prepare the Claude Desktop extension: ${(e as Error).message}`);
    console.log(`You can download it yourself from ${repoUrl}/releases/latest (the .mcpb file).`);
    process.exitCode = 1;
  }
}

main();
