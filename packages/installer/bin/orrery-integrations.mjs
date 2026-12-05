#!/usr/bin/env node
// Thin executable entrypoint for `npx @forge-orbit/orrery-integrations`.
import { runCli } from "../src/cli.mjs";
import { redact } from "../src/shared/hook-runtime.mjs";

// A piped consumer such as `... --list | head` may close stdout early.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error?.code === "EPIPE") process.exit(0);
    throw error;
  });
}

try {
  process.exitCode = await runCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`orrery-integrations: ${redact(error?.message ?? "unexpected failure")}\n`);
  process.exitCode = 1;
}
