#!/usr/bin/env node
import { runCli } from "./cli/commands.js";

async function main() {
  try {
    const result = await runCli(process.argv.slice(2));
    if (result.output) {
      console.log(result.output.trimEnd());
    }

    if (!result.keepAlive) {
      process.exitCode = result.exitCode;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

void main();
