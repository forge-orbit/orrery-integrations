// Formal-check adapter: drive an In-Process Integration's synced
// `inbox-wait.mjs` directly with the same line protocol the stdio checker uses.
//
// Usage: `node in-process-adapter.mjs <path-to-inbox-wait.mjs>`.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const modulePath = process.argv[2];
if (!modulePath) {
  console.error("in-process-adapter: pass a path to inbox-wait.mjs");
  process.exit(2);
}

const { createMcpClient, OrreryMcpError, waitForInput } = await import(
  pathToFileURL(modulePath).href
);
const client = createMcpClient();

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  try {
    const result = await waitForInput(request.params.arguments, {
      callTool: client.callTool,
      // Keep the 432 concurrent traces fast; the lease fence and poll order are unchanged.
      pollIntervalMs: 5,
    });
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
  } catch (error) {
    const message = error instanceof OrreryMcpError
      ? error.message
      : "in-process wait failed";
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32000, message },
    })}\n`);
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
input.on("line", (line) => {
  if (line.trim()) void handle(line);
});
