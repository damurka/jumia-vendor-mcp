/**
 * JSON-in / JSON-out front for accountAdmin.ts, used by the accounts panel
 * (hooks/register.tsx) via $.process.run. The request is read from standard
 * input - never from argv - so a refresh token doesn't appear in process
 * listings. The response never contains a refresh token.
 *
 *   echo '{"op":"list"}' | node src/accounts-cli.ts
 *   ops: list | save {originalName?, name, label?, clientId?, refreshToken?} | delete {name} | test {name}
 */
import { deleteAccount, listAccounts, saveAccount, testAccount } from "./accountAdmin.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  let response: unknown;
  try {
    const req = JSON.parse((await readStdin()) || "{}");
    switch (req.op) {
      case "list":
        response = { ok: true, accounts: await listAccounts() };
        break;
      case "save":
        response = { ok: true, account: await saveAccount(req) };
        break;
      case "delete":
        response = { ok: true, ...(await deleteAccount(String(req.name ?? ""))) };
        break;
      case "test":
        response = { ok: true, ...(await testAccount(String(req.name ?? ""))) };
        break;
      default:
        throw new Error(`Unknown op ${JSON.stringify(req.op)}`);
    }
  } catch (e) {
    response = { ok: false, error: (e as Error).message };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

main();
