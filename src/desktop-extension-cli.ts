/**
 * `/jumia-desktop`: prepare the Claude Desktop extension matching this plugin.
 *
 *   node src/desktop-extension-cli.ts [--force] [--no-open] [--version X.Y.Z]
 *
 * Prints a human-readable result (see desktopExtension.ts). Exit code 1 on failure.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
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

  // Experimental builds are local only - never published - so build the
  // extension from this folder instead of downloading a release.
  if (/experimental/i.test(version)) {
    try {
      console.log("Experimental build: packing the Claude Desktop extension from this folder (takes a minute)...");
      execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-mcpb.ts")], { cwd: ROOT, stdio: "pipe", timeout: 170_000 });
      const dist = path.join(ROOT, "dist");
      const file = readdirSync(dist)
        .filter((f) => f.endsWith(".mcpb") && f.includes(version))
        .map((f) => path.join(dist, f))[0];
      if (!file) throw new Error(`no .mcpb for ${version} in ${dist}`);
      if (!argv.includes("--no-open")) revealInFileManager(file);
      console.log(
        `Built ${file}\nIn Claude Desktop: Settings > Extensions > Install Extension..., pick that file, and continue past ` +
          `the unsigned warning. It installs as "Jumia Vendor Center (Experimental)", separate from the stable extension - ` +
          "turn one of them off so Claude doesn't see every tool twice.",
      );
    } catch (e) {
      console.log(`Could not build the experimental extension: ${(e as Error).message}\nRun \`npm run build:mcpb\` in ${ROOT}.`);
      process.exitCode = 1;
    }
    return;
  }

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
