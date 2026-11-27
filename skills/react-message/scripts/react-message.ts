#!/usr/bin/env -S bun run --no-env-file --no-install --config=/opt/air/skill-bunfig.toml

import { parseArgs } from "node:util";
import {
  callSkillApi,
  exitWithError,
  outputResult,
  parseBaseArgs,
  SkillSessionUnresolvedError,
} from "../../lib/client.ts";

export interface ReactMessageArgs {
  sessionId?: string;
  apiUrl?: string;
  emoji?: string;
}

export function parseReactMessageArgs(argv: string[]): ReactMessageArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      "session-id": { type: "string", short: "s" },
      "api-url": { type: "string", short: "a" },
      emoji: { type: "string", short: "e" },
    },
    strict: false,
    allowPositionals: true,
  });

  return {
    sessionId: typeof values["session-id"] === "string" ? values["session-id"] : undefined,
    apiUrl: typeof values["api-url"] === "string" ? values["api-url"] : undefined,
    emoji: typeof values.emoji === "string" ? values.emoji : undefined,
  };
}

function printHelp(): void {
  console.log(
    `Usage: react-message --session-id <id> --emoji <emoji> [--api-url <url>]\n\n` +
      `Add one emoji reaction to the message that triggered this conversation.\n\n` +
      `Options:\n` +
      `  --session-id <id>   Literal Skill API session id from your system prompt\n` +
      `  --emoji <emoji>     Platform reaction value (or a Unicode emoji character)\n` +
      `  --api-url <url>     Override the Skill API base URL (normally from the environment)\n` +
      `  --help              Show this help and exit`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help")) {
    printHelp();
    return;
  }
  try {
    const { emoji } = parseReactMessageArgs(argv);
    const { sessionId, apiUrl } = parseBaseArgs(argv);

    if (!emoji) {
      exitWithError("Missing required argument: --emoji");
    }

    // Call API
    const result = await callSkillApi(apiUrl, "react-message", sessionId, {
      emoji,
    });

    outputResult(result);

    if (!result.success) {
      process.exit(1);
    }
  } catch (error) {
    exitWithError(
      error instanceof Error ? error.message : String(error),
      error instanceof SkillSessionUnresolvedError ? error.code : undefined,
    );
  }
}

if (import.meta.main) {
  main();
}
