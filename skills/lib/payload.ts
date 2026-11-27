// Shared payload-file helpers for skill scripts.
//
// Free-text content (reply text, memory content, search queries, captions) MUST
// never appear on a shell command line: bash expands `$VAR` in double-quoted
// arguments before the script runs, corrupting content and leaking subprocess
// environment variables into external channels. Instead, the agent stages the
// text in a payload file under its session staging directory — the ABSOLUTE
// path rendered into the agent's system prompt, which every bundled prompt and
// retry message supplies as a literal in both spawn shapes — via the ACP
// filesystem interface (edit/write tool), and the script reads it back verbatim.
//
// Legacy compatibility (pinned by tests): older OpenCode sessions and any
// operator-mounted prompt that still instructs the token form keep working
// unchanged — bash expands `"$TMPDIR/$SESSION_ID/x.md"` (per-spawn) and the ACP
// path boundary expands structured-tool token paths from its own per-session
// context, so a token-path payload arrives here as an ordinary expanded path
// and resolves exactly as the literal form does. Nothing in this file reads
// `$TMPDIR`/`$SESSION_ID` itself; the resolution below consumes only the
// pointer, the CLI argument, and the script cwd.

import fs from "node:fs";
import fsp from "node:fs/promises";
import { isAbsolute, resolve, sep as SEPARATOR } from "node:path";
import { SKILL_SESSION_UNRESOLVED, unresolvedSessionPointerMessage } from "./client.ts";

/**
 * Error raised by the payload helpers on a contract failure.
 * Carries a stable machine-readable `code` plus a human (LLM-audience) guidance
 * message that states what went wrong, why it matters, and the correct pattern
 * with a copy-pasteable example invocation.
 */
export class PayloadError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PayloadError";
    this.code = code;
  }
}

/**
 * Legacy free-text CLI argument flags. Any token matching this pattern is
 * rejected: exact `--message` / `--content` / `--query` / `--caption` (with a
 * following whitespace-separated value) or the attached `--flag=value` form.
 * Distinct tokens such as `--message-id`, `--message-file`, `--content-file`,
 * `--query-file`, `--caption-file` do not match and are unaffected.
 */
export const LEGACY_FREE_TEXT_FLAG_PATTERN = /^--(?:message|content|query|caption)(?:=|$)/;

/**
 * Additional free-text CLI flags forbidden for the `send-email` compose request
 * contract (`email-compose-skill`): a composed recipient, subject or body passed
 * as a shell argument would be expanded by the shell (silently corrupting `$`
 * content and leaking subprocess environment variables) and would bypass the
 * request-file containment boundary the compose contract is built on. They are
 * rejected only for the scripts that pass
 * `extraFreeTextFlags: EMAIL_COMPOSE_FREE_TEXT_FLAGS`, so every other script's
 * behavior is unchanged.
 */
export const EMAIL_COMPOSE_FREE_TEXT_FLAGS: readonly string[] = Object.freeze([
  "--to",
  "--subject",
  "--body",
]);

/**
 * Whether `token` is one of the extra forbidden free-text flags, in either the
 * exact (`--to`) or attached (`--to=a@b`) form. Bare-string flags such as
 * `--to-file` do not match.
 */
function matchesExtraFreeTextFlag(token: string, flags: readonly string[]): string | undefined {
  for (const flag of flags) {
    if (token === flag || token.startsWith(`${flag}=`)) return flag;
  }
  return undefined;
}

/**
 * Boundary-safe containment check: true when `path` equals `base` or starts with
 * `base` followed by a path separator. Rejects sibling-prefix escapes such as
 * `{base}-2` and `{base}2`.
 */
export function isWithinDir(path: string, base: string): boolean {
  const resolvedPath = resolve(path);
  const resolvedBase = resolve(base);
  if (resolvedPath === resolvedBase) return true;
  return resolvedPath.startsWith(resolvedBase + SEPARATOR);
}

/**
 * Resolve the session staging base directory.
 *
 * The staging area is the session's own workspace tmp dir (`{workspace}/tmp/
 * {sessionId}`), which is the absolute path every bundled prompt renders as
 * `{{ tmpDir }}` and hands the agent as a LITERAL (the ACP path boundary
 * additionally still expands the legacy `$TMPDIR` token form for
 * edit/write-tool paths — a compat route, not the instructed one).
 * Resolution order:
 *  1. Shared-process mode (`SKILL_SHARED_PROCESS=1`): the current-session
 *    pointer (`{SKILL_JWT_DIR}/active.json`) is the ONLY source — it carries
 *    the owning session's staging root written by the process pool at lease
 *    acquisition, plus the CURRENT session id (the pooled process carries no
 *    spawn-time session identity, so the CLI `--session-id` may name anything
 *    there — including an id this process never owned). A
 *    missing, unreadable, or malformed pointer throws `SKILL_SESSION_UNRESOLVED`
 *    BEFORE any payload file is read or deleted — there is NO CLI-argument
 *    fallback, because a backgrounded/late-running pooled script could name a
 *    sibling session's id (same workspace) and read plus delete that session's
 *    staged content; the later JWT check gates the API call, not the file I/O.
 *  2. Per-spawn mode / pointer unavailable: `{cwd}/tmp/{sessionId}`, where the
 *    script's cwd is the session workspace and `sessionId` is the CLI arg (in
 *    the per-spawn shape that argument is the literal id rendered in the
 *    prompt — the same value `$SESSION_ID` names there). The pointer is
 *    honored only when
 *    it names this exact session, so a stale pointer left by a crashed pool
 *    run cannot hijack the staging boundary.
 *
 * The process-level `TMPDIR` is deliberately NOT consulted: in shared-process
 * mode it is channel-scoped (`{dataRoot}/channel-tmp/{poolKey}`) and is never a
 * staging area (cross-user payloads must stay inside the owner's workspace).
 */
/**
 * Strict pointer schema: `sessionId` and `staging` must be non-empty strings
 * (numbers/objects/null are malformed), and in shared-process mode `staging`
 * must be an absolute path — the pool writes absolute staging roots, so a
 * relative value means the pointer is corrupt and must fail loud instead of
 * resolving against some script cwd.
 */
function isPointerShape(
  parsed: unknown,
  requireAbsoluteStaging: boolean,
): parsed is { sessionId: string; staging: string } {
  if (typeof parsed !== "object" || parsed === null) return false;
  const o = parsed as Record<string, unknown>;
  if (typeof o.sessionId !== "string" || o.sessionId.length === 0) return false;
  if (typeof o.staging !== "string" || o.staging.length === 0) return false;
  return !requireAbsoluteStaging || isAbsolute(o.staging);
}

export function resolvePayloadBase(
  cwd: string,
  sessionId: string,
  options: { requireSessionMatch?: boolean } = {},
): string {
  const jwtDir = process.env["SKILL_JWT_DIR"];
  const shared = process.env["SKILL_SHARED_PROCESS"] === "1";
  if (jwtDir) {
    let parsed: unknown;
    try {
      const raw = fs.readFileSync(`${jwtDir}/active.json`, "utf8");
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    // In shared mode the pointer normally outranks the CLI value (the pooled process carries no
    // spawn-time identity). A caller that has ALREADY resolved its owning session
    // (`requireSessionMatch`) demands the pointer to agree with it instead: a pointer that moved to
    // another session between identity resolution and the payload read fails closed rather than
    // pointing the containment boundary at a sibling session's staging directory.
    if (isPointerShape(parsed, shared)) {
      const pointerScopeMatches = options.requireSessionMatch === true
        ? parsed.sessionId === sessionId
        : (shared || parsed.sessionId === sessionId);
      if (pointerScopeMatches) {
        return resolve(parsed.staging, parsed.sessionId);
      }
    }
    if (shared) {
      // Shared mode demands a VALID pointer (readable, non-empty string fields,
      // absolute staging): anything else is a hard failure before any payload
      // file is touched.
      throw new PayloadError(SKILL_SESSION_UNRESOLVED, unresolvedSessionPointerMessage(jwtDir));
    }
  } else if (shared) {
    throw new PayloadError(
      SKILL_SESSION_UNRESOLVED,
      unresolvedSessionPointerMessage(jwtDir),
    );
  }
  return sessionId ? resolve(cwd, "tmp", sessionId) : resolve(cwd, "tmp");
}

/**
 * Resolve a payload path against the script's working directory (the session
 * workspace) and require it to be inside the session staging directory.
 *
 * - The resolved path must be inside the session staging base (boundary-safe,
 *   so `{base}-2`/`{base}2` siblings are rejected).
 * - When the file exists, its REAL path (`realpathSync`) is re-checked for
 *   containment so a symlink escaping the staging directory (e.g. pointing at
 *   `/etc/passwd` or into another session's directory) is rejected.
 *
 * Throws {@link PayloadError} with `SKILL_PAYLOAD_OUT_OF_BOUNDS` or
 * `SKILL_PAYLOAD_NOT_FOUND`; otherwise returns the resolved real path.
 */
export function resolvePayloadPath(
  payloadPath: string,
  cwd: string,
  sessionId: string,
  options: {
    flagName: string;
    example: string;
    fileName: string;
    requireSessionMatch?: boolean;
  },
): string {
  const base = resolvePayloadBase(cwd, sessionId, {
    requireSessionMatch: options.requireSessionMatch,
  });
  const resolved = resolve(cwd, payloadPath);

  if (!isWithinDir(resolved, base)) {
    throw new PayloadError(
      "SKILL_PAYLOAD_OUT_OF_BOUNDS",
      outOfBoundsMessage(payloadPath, base, options),
    );
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    throw new PayloadError("SKILL_PAYLOAD_NOT_FOUND", notFoundMessage(payloadPath, options));
  }

  if (!isWithinDir(realPath, base)) {
    throw new PayloadError(
      "SKILL_PAYLOAD_OUT_OF_BOUNDS",
      outOfBoundsMessage(payloadPath, base, options),
    );
  }

  return realPath;
}

/**
 * A payload file read by a skill script, with the resolved real path retained
 * so the script can hand the same bytes to the Skill API and later delete it.
 */
export interface PayloadFile {
  content: string;
  /** Real path resolved and containment-checked against the staging directory. */
  path: string;
}

/**
 * Read the value of a payload-file argument from raw CLI arguments and keep
 * the file in place.
 *
 * - Any token matching {@link LEGACY_FREE_TEXT_FLAG_PATTERN} raises
 *   `SKILL_LEGACY_FLAG` (both `--flag value` and `--flag=value` forms).
 * - Any token matching a caller-supplied `extraFreeTextFlags` entry (for the
 *   compose request contract: `--to` / `--subject` / `--body`) raises
 *   `SKILL_LEGACY_FLAG` the same way, before any file is touched.
 * - The payload value comes from `--<flagName>-file` (or `--<flagName>-file=…`
 *   or the configured short alias).
 * - The value is resolved via {@link resolvePayloadPath} and read verbatim as
 *   UTF-8.
 * - A REQUIRED payload with no flag raises `SKILL_MISSING_PAYLOAD`; an
 *   OPTIONAL payload that is omitted returns `undefined`.
 *
 * Returns the file content (which may be an empty string) and its real path.
 */
export async function readPayloadFile(
  args: string[],
  flagName: string,
  options: {
    sessionId: string;
    example: string;
    fileName: string;
    alias?: string;
    required?: boolean;
    cwd?: string;
    /**
     * Additional free-text flags this script refuses (exact or `=value` form).
     * Default: none, so existing scripts are unaffected.
     */
    extraFreeTextFlags?: readonly string[];
    /**
     * Require the shared-mode pointer to name exactly `sessionId` instead of
     * outranking it. Set only by scripts that resolved their owning session
     * themselves first (the compose contract), so a moved pointer fails closed.
     */
    requireSessionMatch?: boolean;
  },
): Promise<PayloadFile | undefined> {
  const fileFlag = `--${flagName}-file`;
  const required = options.required ?? true;
  const cwd = options.cwd ?? process.cwd();
  const extraFreeTextFlags = options.extraFreeTextFlags ?? [];

  let value: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (LEGACY_FREE_TEXT_FLAG_PATTERN.test(token)) {
      throw new PayloadError("SKILL_LEGACY_FLAG", legacyFlagMessage(flagName, options));
    }
    const rejectedFlag = matchesExtraFreeTextFlag(token, extraFreeTextFlags);
    if (rejectedFlag !== undefined) {
      throw new PayloadError(
        "SKILL_LEGACY_FLAG",
        extraFreeTextFlagMessage(rejectedFlag, flagName, options),
      );
    }
    if (token === fileFlag) {
      value = args[i + 1];
    } else if (token.startsWith(`${fileFlag}=`)) {
      value = token.substring(fileFlag.length + 1);
    } else if (options.alias && token === `-${options.alias}`) {
      value = args[i + 1];
    } else if (options.alias && token.startsWith(`-${options.alias}=`)) {
      value = token.substring(options.alias.length + 2);
    }
  }

  if (value === undefined) {
    if (!required) return undefined;
    throw new PayloadError("SKILL_MISSING_PAYLOAD", missingPayloadMessage(flagName, options));
  }

  const path = resolvePayloadPath(value, cwd, options.sessionId, {
    flagName,
    example: options.example,
    fileName: options.fileName,
    requireSessionMatch: options.requireSessionMatch,
  });

  let content: string;
  try {
    content = await fsp.readFile(path, "utf8");
  } catch {
    throw new PayloadError(
      "SKILL_PAYLOAD_NOT_FOUND",
      notFoundMessage(value, {
        flagName,
        example: options.example,
        fileName: options.fileName,
      }),
    );
  }

  return { content, path };
}

/**
 * Read the value of a payload-file argument and consume the file.
 *
 * Thin wrapper over {@link readPayloadFile}: after a successful read the
 * payload file is best-effort deleted, preserving the read-and-delete behavior
 * every pre-existing caller relies on.
 */
export async function readPayloadArg(
  args: string[],
  flagName: string,
  options: {
    sessionId: string;
    example: string;
    fileName: string;
    alias?: string;
    required?: boolean;
    cwd?: string;
    extraFreeTextFlags?: readonly string[];
    requireSessionMatch?: boolean;
  },
): Promise<string | undefined> {
  const payload = await readPayloadFile(args, flagName, options);
  if (payload === undefined) return undefined;

  // Best-effort: the payload is consumed; remove it so it cannot be re-sent or
  // confuse a later session. Failures are ignored (read-only filesystem, etc.).
  try {
    await fsp.unlink(payload.path);
  } catch {
    // Ignore deletion failures.
  }

  return payload.content;
}

function twoStepGuidance(flagName: string, options: { fileName: string; example: string }): string {
  return (
    `1. Write the text to the session staging directory shown in your system prompt ` +
    `(the absolute path rendered there; the payload file is ${options.fileName} inside it) using your edit/write tool. ` +
    `2. Invoke the script with --${flagName}-file pointing at that file. ` +
    `Example: ${options.example}`
  );
}

function legacyFlagMessage(
  flagName: string,
  options: { fileName: string; example: string },
): string {
  return (
    `The --${flagName} argument is no longer supported: free-text content passed on the command line ` +
    `is expanded by the shell before the script runs, so a $ in your text (e.g. $0, $HOME, $API_KEY) ` +
    `is either corrupted or leaks subprocess environment variables into the message. You must NOT put ` +
    `message content on the command line. Instead, ${twoStepGuidance(flagName, options)}`
  );
}

function extraFreeTextFlagMessage(
  rejectedFlag: string,
  flagName: string,
  options: { fileName: string; example: string },
): string {
  return (
    `The ${rejectedFlag} argument is not supported: recipient, subject and body of a composed message ` +
    `must never be passed on the command line — the shell expands a $ in them (e.g. $0, $HOME, ` +
    `$API_KEY) before the script runs, which corrupts the text and can leak subprocess environment ` +
    `variables into the message, and a destination passed as an argument would bypass the ` +
    `request-file containment boundary. Instead, ${twoStepGuidance(flagName, options)}`
  );
}

function missingPayloadMessage(
  flagName: string,
  options: { fileName: string; example: string },
): string {
  return (
    `Missing required argument: --${flagName}-file. The ${flagName} content must be passed via a ` +
    `payload file, never on the command line. ${twoStepGuidance(flagName, options)}`
  );
}

function outOfBoundsMessage(
  value: string,
  base: string,
  options: { flagName: string; fileName: string; example: string },
): string {
  return (
    `The payload file "${value}" is outside the session staging directory ` +
    `"${base}" — the absolute staging directory rendered in your system prompt. The script only reads payload files from its own ` +
    `session's staging directory — this prevents sending the content of arbitrary files (workspace ` +
    `memory, notes, ~/.git-credentials, another session's directory, or a symlink escaping the ` +
    `staging directory). ${twoStepGuidance(options.flagName, options)}`
  );
}

function notFoundMessage(
  value: string,
  options: { flagName: string; fileName: string; example: string },
): string {
  return (
    `The payload file "${value}" does not exist or cannot be read. The script reads content from a ` +
    `file staged inside the absolute session staging directory rendered in your system prompt, so the file must be written FIRST with your edit/write ` +
    `tool before invoking the script. ${twoStepGuidance(options.flagName, options)}`
  );
}
