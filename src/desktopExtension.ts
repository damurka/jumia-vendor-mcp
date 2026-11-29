/**
 * Sets up the Claude Desktop side from a Claude Code install (`/jumia-desktop`).
 *
 * Claude Code plugins and Claude Desktop extensions are separate systems and
 * neither app can install into the other, so this does everything up to the
 * one click Claude Desktop must make itself:
 *   1. works out which extension version matches this plugin (its package.json);
 *   2. checks what Claude Desktop already has - an installed Jumia extension
 *      (and its version), or an old hand-added `jumia-vendor-center` entry in
 *      claude_desktop_config.json that would run a second copy;
 *   3. downloads jumia-vendor-mcp-<version>.mcpb from the matching GitHub
 *      Release into the Downloads folder (skipped when Desktop is already on
 *      this version, unless forced);
 *   4. opens the folder, and returns the remaining step as text.
 *
 * Nothing here changes Claude Desktop's own files: installing stays Desktop's
 * decision, made in its own Settings > Extensions screen.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface DesktopPaths {
  /** Claude Desktop's data folder (holds claude_desktop_config.json and "Claude Extensions"). */
  desktopDir: string;
  downloadsDir: string;
}

export function defaultPaths(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): DesktopPaths {
  const home = os.homedir();
  const desktopDir =
    platform === "win32"
      ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude")
      : platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Claude")
        : path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude");
  return { desktopDir, downloadsDir: path.join(home, "Downloads") };
}

export function assetUrl(repoUrl: string, name: string, version: string): string {
  const repo = repoUrl.replace(/\.git$/, "").replace(/\/+$/, "");
  return `${repo}/releases/download/${name}--v${version}/${name}-${version}.mcpb`;
}

export interface InstalledExtension {
  folder: string;
  version: string;
}

/** Jumia extensions Claude Desktop has installed (manifest name jumia-vendor-mcp), from its "Claude Extensions" folder. */
export async function findInstalledExtensions(desktopDir: string, name: string): Promise<InstalledExtension[]> {
  const root = path.join(desktopDir, "Claude Extensions");
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return [];
  }
  const found: InstalledExtension[] = [];
  for (const entry of entries) {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(root, entry, "manifest.json"), "utf8"));
      if (manifest.name === name) found.push({ folder: path.join(root, entry), version: String(manifest.version) });
    } catch {
      // not an extension folder, or unreadable - ignore
    }
  }
  return found;
}

/** A hand-added server entry for this server in claude_desktop_config.json, if any. */
export async function findConfigEntry(desktopDir: string, serverName: string): Promise<string | null> {
  try {
    const config = JSON.parse(await fs.readFile(path.join(desktopDir, "claude_desktop_config.json"), "utf8"));
    const entry = config?.mcpServers?.[serverName];
    return entry ? JSON.stringify(entry.args ?? entry.command ?? entry) : null;
  } catch {
    return null;
  }
}

export interface PrepareOptions {
  name: string;
  version: string;
  repoUrl: string;
  paths: DesktopPaths;
  force?: boolean;
  fetchFn?: typeof fetch;
}

export interface PrepareResult {
  version: string;
  url: string;
  installed: InstalledExtension[];
  configEntry: string | null;
  /** Set when a file was downloaded. */
  file: string | null;
  bytes: number | null;
  upToDate: boolean;
}

export async function prepareDesktopExtension(opts: PrepareOptions): Promise<PrepareResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const url = assetUrl(opts.repoUrl, opts.name, opts.version);
  const installed = await findInstalledExtensions(opts.paths.desktopDir, opts.name);
  const configEntry = await findConfigEntry(opts.paths.desktopDir, "jumia-vendor-center");
  const upToDate = installed.some((e) => e.version === opts.version);
  if (upToDate && !opts.force) {
    return { version: opts.version, url, installed, configEntry, file: null, bytes: null, upToDate };
  }

  const resp = await fetchFn(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (!resp.ok) {
    throw new Error(
      resp.status === 404
        ? `No Claude Desktop extension is published for version ${opts.version} yet (${url}).`
        : `Download failed: HTTP ${resp.status} from ${url}`,
    );
  }
  const data = Buffer.from(await resp.arrayBuffer());
  // An .mcpb is a zip archive: "PK" magic bytes.
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new Error(`The download from ${url} is not an extension file (${data.length} bytes).`);
  }
  await fs.mkdir(opts.paths.downloadsDir, { recursive: true });
  const file = path.join(opts.paths.downloadsDir, `${opts.name}-${opts.version}.mcpb`);
  const tmp = `${file}.${process.pid}.part`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
  return { version: opts.version, url, installed, configEntry, file, bytes: data.length, upToDate };
}

/** Opens the folder with the file selected, without waiting for the file manager. */
export function revealInFileManager(file: string, platform: NodeJS.Platform = process.platform): void {
  const [cmd, args] =
    platform === "win32"
      ? ["explorer.exe", [`/select,${file}`]]
      : platform === "darwin"
        ? ["open", ["-R", file]]
        : ["xdg-open", [path.dirname(file)]];
  try {
    spawn(cmd, args as string[], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // Opening the folder is a convenience; the message still gives the path.
  }
}

export function describeResult(r: PrepareResult): string {
  const lines: string[] = [];
  if (r.upToDate) {
    lines.push(`Claude Desktop already has the Jumia Vendor Center extension ${r.version} - nothing to do.`);
  } else {
    const have = r.installed.length ? `Claude Desktop has version ${r.installed.map((e) => e.version).join(", ")}; ` : "";
    lines.push(`${have}downloaded the Claude Desktop extension ${r.version}:`);
    lines.push(`  ${r.file}`);
    lines.push("");
    lines.push("One step left, in Claude Desktop:");
    lines.push("  Settings > Extensions > Install Extension... > pick that file.");
    lines.push("  It warns the extension is unsigned (self-published) - continue.");
    lines.push("  Leave its Client Id / Refresh Token fields empty: it uses the accounts already set up here.");
  }
  if (r.configEntry) {
    lines.push("");
    lines.push(
      "Note: claude_desktop_config.json also has a hand-added \"jumia-vendor-center\" server " +
        `(${r.configEntry}). Remove that entry so Claude Desktop doesn't run two copies.`,
    );
  }
  return lines.join("\n");
}
