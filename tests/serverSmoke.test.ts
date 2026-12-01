/**
 * Smoke test: the server module must import cleanly and register every
 * tool, without making any network calls or requiring real credentials
 * (the lazy getCtx() singleton in server.ts must not be touched just by
 * importing).
 *
 * Static ESM imports are hoisted above other top-level code, so setting
 * fake env vars before a static `import './server.ts'` would NOT guarantee
 * they're set before the module's own top-level code runs. This test uses
 * a dynamic `await import(...)` instead, after setting the env vars, to
 * preserve that ordering - the same thing test_server_smoke.py relies on
 * by setting os.environ before its (necessarily later-evaluated) import.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

// Never read the developer's real ~/.config/jumia-vendor-mcp from a test.
process.env.JUMIA_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), "jumia-mcp-smoke-"));
process.env.JUMIA_CLIENT_ID = "test-client-id";
process.env.JUMIA_REFRESH_TOKEN = "test-refresh-token";
delete process.env.JUMIA_ACCOUNT_NAME;

const serverModule = await import("../src/server.ts");
const { accountCredentialsPath, writeCredentials } = await import("../src/credentials.ts");

const ACCOUNTLESS = new Set(["check_content_policy", "merge_variant_fragments", "list_accounts"]);

interface InternalRegisteredTool {
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}
interface InternalMcpServer {
  _registeredTools: Record<string, InternalRegisteredTool>;
  _registeredResources: Record<string, unknown>;
  _registeredPrompts: Record<string, unknown>;
}

test("all expected tools are registered", () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  const names = new Set(Object.keys(internal._registeredTools));
  const expected = [
    "list_shops",
    "list_brands",
    "list_categories",
    "get_attribute_set",
    "find_outdated_products",
    "deactivate_products",
    "create_products",
    "update_products",
    "update_price",
    "update_stock",
    "get_feed_status",
    "sync_products",
    "list_products",
    "get_stock",
    "find_duplicate_products",
    "find_variant_fragments",
    "merge_variant_fragments",
    "check_content_policy",
    "list_orders",
    "get_order_items",
    "cancel_order_items",
    "get_shipment_providers",
    "pack_orders",
    "pack_orders_v2",
    "mark_ready_to_ship",
    "print_shipping_labels",
    "create_consignment",
    "update_consignment",
    "get_consignment_stock",
    "get_payout_statements",
    "list_accounts",
    "orders_report",
    "returns_report",
    "pending_shipments",
    "payout_report",
    "daily_briefing",
    "restock_check",
    "stock_coverage",
    "catalog_audit",
  ];
  const missing = expected.filter((name) => !names.has(name));
  assert.deepEqual(missing, [], `missing tools: ${missing.join(", ")}`);
});

test("deactivate_products rejects an entry missing business_client_codes", async () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  const handler = internal._registeredTools.deactivate_products.handler;
  await assert.rejects(
    () => handler({ products: [{ id: "p1", sellerSku: "sku1" }] }),
    (err: Error) => err.message.includes("business_client_codes"),
  );
});

test("create_products blocks locally on a known content-policy phrase, before any network call", async () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  const handler = internal._registeredTools.create_products.handler;
  await assert.rejects(
    () =>
      handler({
        shop_id: "shop1",
        products: [
          {
            sellerSku: "sku1",
            attributes: [{ name: "short_description", value: "Raised edges for camera and screen protection" }],
          },
        ],
      }),
    (err: Error) => err.message.includes("blacklist") && err.message.includes("sku1"),
  );
});

test("every Vendor Center tool takes `account` and rejects an unknown one before doing anything", async () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  for (const [name, tool] of Object.entries(internal._registeredTools)) {
    if (ACCOUNTLESS.has(name)) continue;
    await assert.rejects(
      () => tool.handler({ account: "no-such-account" }),
      (err: Error) => err.message.includes('Unknown account "no-such-account"'),
      name,
    );
  }
});

test("list_accounts shows the single env-configured account without exposing secrets", async () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  const result = (await internal._registeredTools.list_accounts.handler({ check: false })) as { content: Array<{ text: string }> };
  const text = result.content.map((c) => c.text).join("\n");
  const body = JSON.parse(text);
  assert.equal(body.accounts.length, 1);
  assert.equal(body.accounts[0].account, "default");
  assert.equal(body.accounts[0].clientId, "...ent-id"); // last 6 characters of "test-client-id" only
  assert.ok(!text.includes("test-refresh-token"));
});

// Runs last: adds a second account, which changes the rules for everything after it.
test("with two accounts, tools need `account`, and only report tools accept \"all\"", async () => {
  await writeCredentials("beta-client", "beta-token", accountCredentialsPath("beta"));
  const internal = serverModule.server as unknown as InternalMcpServer;

  await assert.rejects(
    () => internal._registeredTools.list_orders.handler({}),
    (err: Error) => /2 Jumia accounts are configured \("beta", "default"\)/.test(err.message),
  );
  await assert.rejects(
    () => internal._registeredTools.pack_orders.handler({ account: "all", order_items: [] }),
    (err: Error) => err.message.includes("only accepted by the report tools"),
  );
  await assert.rejects(
    () => internal._registeredTools.orders_report.handler({}),
    (err: Error) => err.message.includes('or "all"'),
  );
});

test("MCP resources are registered", () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  const resourceNames = Object.keys(internal._registeredResources);
  assert.ok(resourceNames.includes("docs://workflows"), `missing workflows resource, got: ${resourceNames}`);
  assert.ok(resourceNames.includes("docs://api-reference"), `missing api-reference resource, got: ${resourceNames}`);
});

test("MCP prompts are registered", () => {
  const internal = serverModule.server as unknown as InternalMcpServer;
  const promptNames = Object.keys(internal._registeredPrompts);
  const expected = [
    "daily-briefing",
    "restock-check",
    "returns-analysis",
    "fulfillment-pipeline",
    "payout-check",
    "stock-coverage",
    "catalog-audit",
    "weekly-report",
  ];
  const missing = expected.filter((name) => !promptNames.includes(name));
  assert.deepEqual(missing, [], `missing prompts: ${missing.join(", ")}`);
});
