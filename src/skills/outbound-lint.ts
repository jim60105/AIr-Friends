// src/skills/outbound-lint.ts
//
// Server-owned pre-delivery checker pipeline for `send-reply`, `edit-reply`
// and `send-file` captions on Discord and Misskey.
//
// The agent stages its text in a payload file under the session staging
// directory. This module validates that path (absolute, inside the session
// staging directory, real-path contained in the workspace `tmp` root, regular
// file, size-capped), reads it ONCE, and runs every configured checker
// concurrently against that exact file. Delivery proceeds only when every
// checker exits 0.
//
// Checkers run without a shell, with an empty environment, stdin ignored and
// the daemon working directory captured once at composition. No session,
// workspace, request or agent value reaches the environment or argv.

import { type ChildProcess, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import type { SkillResult } from "./types.ts";

/** Largest accepted staged payload. See design.md for the rationale. */
export const OUTBOUND_PAYLOAD_MAX_BYTES = 16 * 1024;

export const OUTBOUND_LINT_REJECTED = "SKILL_OUTBOUND_LINT_REJECTED";
export const OUTBOUND_LINT_UNAVAILABLE = "SKILL_OUTBOUND_LINT_UNAVAILABLE";
export const OUTBOUND_PAYLOAD_INVALID = "SKILL_OUTBOUND_PAYLOAD_INVALID";

/** Fixed agent-facing error for a checker rejection (never contains checker output). */
export const OUTBOUND_LINT_REJECTED_ERROR =
  "The outbound message checker rejected the staged text; nothing was sent. Revise the text " +
  "in the same payload file and call this skill again in this turn.";

/** Fixed agent-facing error for an unavailable checker. */
export const OUTBOUND_LINT_UNAVAILABLE_ERROR =
  "The outbound message checker could not run; nothing was sent. Do not rewrite the text " +
  "blindly — report the unavailable or misconfigured checker.";

/** Fixed agent-facing error for an unusable payload path. */
export const OUTBOUND_PAYLOAD_INVALID_ERROR =
  "The outbound payload file could not be used; nothing was sent. Write the text " +
  "to a file under this session's staging directory and pass its absolute path, then call " +
  "this skill again.";

const CHECK_DEADLINE_MS = 5_000;
const DIAGNOSTIC_LIMIT_BYTES = 4_096;

export interface OutboundLintSource {
  /** Raw payload text exactly as staged or posted. */
  raw: string;
  /** Real path of the staged payload file; absent for the text fallback. */
  path?: string;
}

export type OutboundLintRead = OutboundLintSource | { failure: SkillResult };

export type OutboundLintRun = { ok: true } | { ok: false; result: SkillResult };

export interface OutboundLint {
  readSource(input: {
    text: string;
    payloadPath: unknown;
    /** Trusted workspace `tmp/` root; the staging root must stay under it. */
    workspaceTmpRoot: string;
    stagingRoot: string;
  }): Promise<OutboundLintRead>;
  run(source: OutboundLintSource): Promise<OutboundLintRun>;
}

function payloadFailure(): { failure: SkillResult } {
  return {
    failure: {
      success: false,
      error: OUTBOUND_PAYLOAD_INVALID_ERROR,
      code: OUTBOUND_PAYLOAD_INVALID,
    },
  };
}

function unavailableResult(): SkillResult {
  return {
    success: false,
    error: OUTBOUND_LINT_UNAVAILABLE_ERROR,
    code: OUTBOUND_LINT_UNAVAILABLE,
  };
}

interface CapturedStream {
  chunks: Buffer[];
  retainedBytes: number;
  dropped: boolean;
}

interface CheckState {
  check: string;
  done: boolean;
  unavailable: boolean;
  exitCode: number | undefined;
  child?: ChildProcess;
  stdout: CapturedStream;
  stderr: CapturedStream;
}

function captureChunk(stream: CapturedStream, chunk: Buffer, checkDone: () => boolean): void {
  if (checkDone()) return;
  const remaining = DIAGNOSTIC_LIMIT_BYTES - stream.retainedBytes;
  if (chunk.length > remaining) {
    stream.dropped = true;
  }
  if (remaining > 0) {
    const kept = chunk.subarray(0, Math.min(chunk.length, remaining));
    stream.chunks.push(Buffer.from(kept));
    stream.retainedBytes += kept.length;
  }
}

/** Split on 0x0A, strip one trailing 0x0D, drop empty lines. Raw bytes retained. */
function splitRawLines(captured: CapturedStream): Buffer[] {
  const buffer = Buffer.concat(captured.chunks);
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0x0a) {
      lines.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  lines.push(buffer.subarray(start));

  const result: Buffer[] = [];
  for (const rawLine of lines) {
    const line = rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
      ? rawLine.subarray(0, rawLine.length - 1)
      : rawLine;
    if (line.length > 0) result.push(line);
  }
  return result;
}

/** Clip `text` to at most `maxBytes` UTF-8 bytes at a complete code point. */
function clipToBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

interface DiagnosticBuild {
  diagnostic?: string;
  truncated: boolean;
}

function buildDiagnostic(states: readonly CheckState[]): DiagnosticBuild {
  let anyDropped = false;
  const lines: string[] = [];

  for (const state of states) {
    const stdoutLines = splitRawLines(state.stdout);
    const stderrLines = splitRawLines(state.stderr);
    anyDropped = anyDropped || state.stdout.dropped || state.stderr.dropped;

    // Dedupe across both streams on RAW bytes (first occurrence wins), before
    // decoding, so two distinct invalid sequences cannot collapse.
    const seen = new Set<string>();
    const keptStdout: string[] = [];
    const keptStderr: string[] = [];
    for (const line of stdoutLines) {
      const key = line.toString("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      keptStdout.push(line.toString("utf8"));
    }
    for (const line of stderrLines) {
      const key = line.toString("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      keptStderr.push(line.toString("utf8"));
    }

    if (keptStdout.length === 0 && keptStderr.length === 0) continue;
    lines.push(`[${state.check}]`, ...keptStdout, ...keptStderr);
  }

  if (lines.length === 0) return { truncated: anyDropped };

  const output: string[] = [];
  let used = 0;
  let clipped = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const separator = i === 0 ? 0 : 1;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes + separator <= DIAGNOSTIC_LIMIT_BYTES - used) {
      output.push(line);
      used += lineBytes + separator;
      continue;
    }
    if (i === 0) {
      // Only the FIRST line may be clipped: keep the complete code points that fit.
      output.push(clipToBytes(line, DIAGNOSTIC_LIMIT_BYTES - used));
      clipped = true;
    } else {
      clipped = true;
    }
    break;
  }

  return {
    diagnostic: output.join("\n"),
    truncated: anyDropped || clipped,
  };
}

export function createOutboundLint(
  checks: readonly string[],
  daemonCwd: string,
): OutboundLint {
  const configuredChecks = [...checks];

  async function readSource(input: {
    text: string;
    payloadPath: unknown;
    workspaceTmpRoot: string;
    stagingRoot: string;
  }): Promise<OutboundLintRead> {
    const { text, payloadPath, workspaceTmpRoot, stagingRoot } = input;

    if (payloadPath === undefined) {
      return { raw: text };
    }
    if (
      typeof payloadPath !== "string" ||
      payloadPath.length === 0 ||
      !isAbsolute(payloadPath)
    ) {
      return payloadFailure();
    }

    let realFile: string;
    try {
      const realTmpRoot = await fsp.realpath(workspaceTmpRoot);
      const realStaging = await fsp.realpath(stagingRoot);
      // The staging root is either the trusted tmp root itself (legacy
      // workspace-wide staging) or the calling session's DIRECT child of it.
      // A symlink that resolves to a sibling session, to an ancestor, or to a
      // nested path is a redirect, not a staging root.
      const lexicalTmpRoot = resolve(workspaceTmpRoot);
      const lexicalStaging = resolve(stagingRoot);
      const lexicalTrusted = lexicalStaging === lexicalTmpRoot ||
        dirname(lexicalStaging) === lexicalTmpRoot;
      const expectedRealStaging = lexicalStaging === lexicalTmpRoot
        ? realTmpRoot
        : join(realTmpRoot, basename(lexicalStaging));
      const stagingIsTrusted = lexicalTrusted && realStaging === expectedRealStaging;
      if (!stagingIsTrusted) {
        return payloadFailure();
      }
      realFile = await fsp.realpath(payloadPath);
      if (realFile !== realStaging && !realFile.startsWith(realStaging + sep)) {
        return payloadFailure();
      }
    } catch {
      return payloadFailure();
    }

    // O_NONBLOCK keeps a FIFO from blocking the request before we can reject it
    // as a non-regular file; on a regular file the flag has no effect.
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(realFile, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    } catch {
      return payloadFailure();
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > OUTBOUND_PAYLOAD_MAX_BYTES) {
        return payloadFailure();
      }
      const buffer = Buffer.alloc(OUTBOUND_PAYLOAD_MAX_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > OUTBOUND_PAYLOAD_MAX_BYTES) {
        return payloadFailure();
      }
      return { raw: buffer.subarray(0, bytesRead).toString("utf8"), path: realFile };
    } catch {
      return payloadFailure();
    } finally {
      try {
        await handle.close();
      } catch {
        // A close failure after a successful read cannot invalidate the bytes.
      }
    }
  }

  function runChecks(payloadPath: string): Promise<OutboundLintRun> {
    const { promise, resolve } = Promise.withResolvers<OutboundLintRun>();
    const states: CheckState[] = configuredChecks.map((check) => ({
      check,
      done: false,
      unavailable: false,
      exitCode: undefined,
      stdout: { chunks: [], retainedBytes: 0, dropped: false },
      stderr: { chunks: [], retainedBytes: 0, dropped: false },
    }));

    let settled = false;
    const deadline: { timer?: ReturnType<typeof setTimeout> } = {};
    const deadlineAt = Date.now() + CHECK_DEADLINE_MS;

    const aggregate = (): OutboundLintRun => {
      if (states.some((state) => state.unavailable)) {
        return { ok: false, result: unavailableResult() };
      }
      const failing = states.find((state) => state.exitCode !== 0);
      if (failing === undefined) return { ok: true };

      const { diagnostic, truncated } = buildDiagnostic(states);
      return {
        ok: false,
        result: {
          success: false,
          error: OUTBOUND_LINT_REJECTED_ERROR,
          code: OUTBOUND_LINT_REJECTED,
          data: {
            exitCode: failing.exitCode,
            truncated,
            ...(diagnostic === undefined ? {} : { diagnostic }),
          },
        },
      };
    };

    const finish = (result: OutboundLintRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline.timer);
      resolve(result);
    };

    const maybeFinish = (): void => {
      if (states.every((state) => state.done)) {
        finish(aggregate());
      }
    };

    // ONE timer per run, armed BEFORE launching so a failed spawn plus a
    // hanging peer still resolves within the deadline.
    deadline.timer = setTimeout(() => {
      for (const state of states) {
        if (state.done) continue;
        state.done = true;
        state.unavailable = true;
        try {
          state.child?.kill("SIGKILL");
        } catch {
          // Best effort: settlement must not depend on the kill.
        }
        state.child?.stdout?.destroy();
        state.child?.stderr?.destroy();
      }
      finish({ ok: false, result: unavailableResult() });
    }, CHECK_DEADLINE_MS);

    const settleUnavailable = (state: CheckState): void => {
      if (state.done) return;
      state.done = true;
      state.unavailable = true;
      try {
        state.child?.kill("SIGKILL");
      } catch {
        // Best effort.
      }
      state.child?.stdout?.destroy();
      state.child?.stderr?.destroy();
      maybeFinish();
    };

    for (const state of states) {
      const args = extname(state.check) === ".py" ? ["--check", payloadPath] : [payloadPath];

      let child: ChildProcess;
      try {
        child = spawn(state.check, args, {
          cwd: daemonCwd,
          env: {},
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        settleUnavailable(state);
        continue;
      }
      state.child = child;

      const onFailure = (): void => settleUnavailable(state);

      child.on("error", onFailure);
      child.stdout?.on("error", onFailure);
      child.stderr?.on("error", onFailure);
      child.stdout?.on("data", (chunk: Buffer) => {
        captureChunk(state.stdout, chunk, () => state.done);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        captureChunk(state.stderr, chunk, () => state.done);
      });

      child.on("close", (code, signal) => {
        if (state.done) return;
        // A delayed event loop can dispatch this close before the overdue
        // timer callback. The monotonic cutoff, not callback order, decides.
        if (Date.now() >= deadlineAt) {
          settleUnavailable(state);
          return;
        }
        if (signal !== null || typeof code !== "number") {
          settleUnavailable(state);
          return;
        }
        state.done = true;
        state.exitCode = code;
        maybeFinish();
      });
    }
    return promise;
  }

  async function run(source: OutboundLintSource): Promise<OutboundLintRun> {
    let fallbackDir: string | undefined;
    let payloadPath: string;

    try {
      if (source.path === undefined) {
        fallbackDir = await fsp.mkdtemp(join(tmpdir(), "air-outbound-lint-"));
        payloadPath = join(fallbackDir, "payload.md");
        await fsp.writeFile(payloadPath, source.raw, { mode: 0o600, encoding: "utf8" });
      } else {
        payloadPath = source.path;
      }

      return await runChecks(payloadPath);
    } catch {
      // Setup failure after mkdtemp still falls through the finally cleanup.
      return { ok: false, result: unavailableResult() };
    } finally {
      if (fallbackDir !== undefined) {
        try {
          await fsp.rm(fallbackDir, { recursive: true, force: true });
        } catch {
          // Cleanup failure cannot replace the settled result.
        }
      }
    }
  }

  return { readSource, run };
}
