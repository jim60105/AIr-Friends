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
import { accessSync, constants as fsConstants, lstatSync } from "node:fs";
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

/**
 * Protected release installation. The daemon never executes built-ins from
 * an agent-writable skill root, so this path is fixed rather than resolved
 * from configuration, `HOME`, cwd, or `PATH`.
 */
export const OUTBOUND_LINT_PROTECTED_ROOT = "/opt/air/outbound-lint";
/** Historical agent-facing spellings of the shipped checkers (extras only). */
export const OUTBOUND_LINT_HISTORICAL_SKILLS_ROOT = "/home/air/.agents/skills";

const BUILTIN_STYLE_SCRIPTS = [
  {
    label: "writing-style-guideline",
    relative: "writing-style-guideline/scripts/lint.sh",
  },
  {
    label: "chinese-content-writing-guideline",
    relative: "chinese-content-writing-guideline/scripts/lint.sh",
  },
] as const;
const BUILTIN_CONVERTER = {
  label: "chinese-traditional-conversion",
  relative: "chinese-traditional-conversion/scripts/convert.py",
  assets: [
    "chinese-traditional-conversion/assets/char_map.json",
    "chinese-traditional-conversion/assets/ambiguous_chars.json",
    "chinese-traditional-conversion/assets/term_map.json",
    "chinese-traditional-conversion/assets/naer_terms.json",
  ],
} as const;

/** Exact configurations that address a shipped checker as an extra. */
export const OUTBOUND_LINT_RESERVED_EXTRAS: readonly string[] = Object.freeze([
  ...BUILTIN_STYLE_SCRIPTS.map((script) =>
    `${OUTBOUND_LINT_HISTORICAL_SKILLS_ROOT}/${script.relative}`
  ),
  `${OUTBOUND_LINT_HISTORICAL_SKILLS_ROOT}/${BUILTIN_CONVERTER.relative}`,
  ...BUILTIN_STYLE_SCRIPTS.map((script) => `${OUTBOUND_LINT_PROTECTED_ROOT}/${script.relative}`),
  `${OUTBOUND_LINT_PROTECTED_ROOT}/${BUILTIN_CONVERTER.relative}`,
]);

/** One built-in checker resolved from the protected installation. */
export interface OutboundLintBuiltin {
  /** Stable diagnostic label (never derived from a path). */
  readonly label: string;
  /** Absolute interpreter command. */
  readonly command: string;
  /** Argument builder for the staged path and reply-review acknowledgement. */
  readonly args: (payloadPath: string, acceptReview: boolean) => string[];
  /** Fixed supplied environment; the runner adds its private TMPDIR. */
  readonly env: Readonly<Record<string, string>>;
}

/** Composition inputs for the outbound lint runner. */
export interface OutboundLintOptions {
  /**
   * Ordered protected built-ins, or `null` when the protected installation is
   * unavailable. `[]` is reserved for runner tests and custom-only fixtures.
   */
  readonly builtIns: readonly OutboundLintBuiltin[] | null;
  /** Operator-supplied extras; exact shipped spellings are filtered out. */
  readonly extraChecks: readonly string[];
  /** Working directory captured at composition. */
  readonly daemonCwd: string;
  /** Runner-only deadline override for timing fixtures; production is 5,000 ms. */
  readonly deadlineMs?: number;
}

const CHECK_DEADLINE_MS = 5_000;
/** Bounded raw fallback capture per stream. */
const DIAGNOSTIC_LIMIT_BYTES = 4_096;
/** Longest recognized-finding suffix retained per line before it is discarded. */
const FINDING_SUFFIX_MAX_BYTES = 1_024;
/** Hard ceiling for the complete serialized rejection line (status + LF included). */
const RESULT_MAX_BYTES = 768;
const CONVERTER_SUFFIX = "/chinese-traditional-conversion/scripts/convert.py";
/** The transport status the CLI appends to a rejection; reserved in the budget. */
const RESERVED_STATUS_CODE = 400;
const MAX_CHECKER_LABEL_CHARS = 48;
const MAX_RULE_CHARS = 64;
const MAX_LOCATION_DIGITS = 9;
const MAX_FIX_CHARS = 160;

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
  run(source: OutboundLintSource, acceptReview?: boolean): Promise<OutboundLintRun>;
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

/**
 * One recognized blocking finding of a checker. Only the coordinates, rule,
 * an optional explicit replacement and the detail survive; the absolute
 * payload path is never rendered.
 */
interface RecognizedFinding {
  label: string;
  location: string;
  rule: string;
  fix?: string;
  detail: string;
  /** True when a rendered field was shortened (counts as lost output). */
  clipped: boolean;
}

/**
 * Incremental scanner for `<payloadPath>:<line>[:<column>]: ERROR [<rule>] <detail>`.
 * The shared prefix buffer is compared at the start of each line, independent
 * of the bounded raw capture, so a finding beyond the raw cap is still seen.
 */
interface LineScanner {
  readonly prefix: Buffer;
  prefixOffset: number;
  matched: boolean;
  /** This line can no longer match (prefix mismatch). */
  dead: boolean;
  /** The suffix exceeded its cap; the tail is discarded through the next LF. */
  overflow: boolean;
  suffix: number[];
  /** The first recognized finding suffix text on this stream. */
  findingText?: string;
  /** True when the current line has at least one byte of suffix. */
  suffixBytes: number;
}

interface CapturedStream {
  chunks: Buffer[];
  retainedBytes: number;
  dropped: boolean;
  scanner: LineScanner;
}

interface CheckState {
  /** Stable diagnostic label. */
  label: string;
  stage: "builtin" | "extra";
  command: string;
  args: string[];
  env: Record<string, string>;
  detached: boolean;
  done: boolean;
  unavailable: boolean;
  exitCode: number | undefined;
  child?: ChildProcess;
  stdout: CapturedStream;
  stderr: CapturedStream;
}

function createScanner(prefix: Buffer): LineScanner {
  return {
    prefix,
    prefixOffset: 0,
    matched: false,
    dead: false,
    overflow: false,
    suffix: [],
    suffixBytes: 0,
  };
}

export type ProtectedComponentKind = "directory" | "file" | "symlink" | "other";

/** The only filesystem metadata the protected-package check may read. */
export interface ProtectedComponentMeta {
  readonly kind: ProtectedComponentKind;
  readonly uid: number;
  readonly mode: number;
}

/** Injectable filesystem seam so the walk is testable without root. */
export interface ProtectedPackageFs {
  lstat(path: string): ProtectedComponentMeta;
  /** Throws when the requested access would fail. */
  access(path: string, mode: number): void;
  uid(): number | undefined;
}

/**
 * A protected component is safe only when the non-root runtime cannot replace
 * it: root-owned, the expected type (a symlink never matches), and no group or
 * other write bit. Read/traverse access is checked separately by the walker.
 */
export function isSafeProtectedComponent(
  meta: ProtectedComponentMeta,
  expected: "directory" | "file",
  runtimeUid: number | undefined,
): boolean {
  if (runtimeUid === undefined || !Number.isInteger(runtimeUid) || runtimeUid <= 0) {
    return false;
  }
  if (meta.uid !== 0) return false;
  if ((meta.mode & 0o022) !== 0) return false;
  return meta.kind === expected;
}

const BUILTIN_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/bin:/bin",
});

function protectedDirectories(): readonly string[] {
  return [
    "/",
    "/opt",
    "/opt/air",
    OUTBOUND_LINT_PROTECTED_ROOT,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/writing-style-guideline`,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/writing-style-guideline/scripts`,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-content-writing-guideline`,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-content-writing-guideline/scripts`,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-traditional-conversion`,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-traditional-conversion/scripts`,
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-traditional-conversion/assets`,
  ];
}

function protectedFiles(): readonly string[] {
  return [
    ...BUILTIN_STYLE_SCRIPTS.map((script) => `${OUTBOUND_LINT_PROTECTED_ROOT}/${script.relative}`),
    `${OUTBOUND_LINT_PROTECTED_ROOT}/${BUILTIN_CONVERTER.relative}`,
    ...BUILTIN_CONVERTER.assets.map((asset) => `${OUTBOUND_LINT_PROTECTED_ROOT}/${asset}`),
  ];
}

const NATIVE_PROTECTED_PACKAGE_FS: ProtectedPackageFs = {
  lstat(path: string): ProtectedComponentMeta {
    const stat = lstatSync(path);
    return {
      kind: stat.isSymbolicLink()
        ? "symlink"
        : stat.isDirectory()
        ? "directory"
        : stat.isFile()
        ? "file"
        : "other",
      uid: stat.uid,
      mode: stat.mode,
    };
  },
  access(path: string, mode: number): void {
    accessSync(path, mode);
  },
  uid(): number | undefined {
    return typeof process.getuid === "function" ? process.getuid() : undefined;
  },
};

/**
 * Resolve the fixed protected built-in plan. Every ancestor is checked before
 * its children, so a writable or redirected parent fails the whole plan. Any
 * missing, redirected, writable, or unreadable component returns `null`, which
 * composition records as an unavailable plan instead of aborting startup.
 */
export function resolveBuiltinOutboundLintChecks(
  fs: ProtectedPackageFs = NATIVE_PROTECTED_PACKAGE_FS,
): readonly OutboundLintBuiltin[] | null {
  const runtimeUid = fs.uid();
  try {
    for (const directory of protectedDirectories()) {
      if (!isSafeProtectedComponent(fs.lstat(directory), "directory", runtimeUid)) return null;
      fs.access(directory, fsConstants.X_OK);
    }
    for (const file of protectedFiles()) {
      if (!isSafeProtectedComponent(fs.lstat(file), "file", runtimeUid)) return null;
      fs.access(file, fsConstants.R_OK);
    }
  } catch {
    return null;
  }

  const styleCommand = (script: (typeof BUILTIN_STYLE_SCRIPTS)[number]): OutboundLintBuiltin => ({
    label: script.label,
    command: "/usr/bin/bash",
    args: (payloadPath) => [`${OUTBOUND_LINT_PROTECTED_ROOT}/${script.relative}`, payloadPath],
    env: BUILTIN_ENV,
  });

  return [
    ...BUILTIN_STYLE_SCRIPTS.map(styleCommand),
    {
      label: BUILTIN_CONVERTER.label,
      command: "/usr/bin/python3",
      args: (payloadPath, acceptReview) => [
        "-I",
        `${OUTBOUND_LINT_PROTECTED_ROOT}/${BUILTIN_CONVERTER.relative}`,
        "--check",
        "--lint-report",
        ...(acceptReview ? ["--accept-review"] : []),
        payloadPath,
      ],
      env: BUILTIN_ENV,
    },
  ];
}

/** Clip `text` to at most `maxChars` code points, marking the cut. */
function clipChars(text: string, maxChars: number): { text: string; clipped: boolean } {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, clipped: false };
  return { text: `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`, clipped: true };
}

// oxlint-disable-next-line no-control-regex
const ANSI_SGR = /\x1b\[[0-9;]*m/g;

function stripAnsiSgr(text: string): string {
  return text.replace(ANSI_SGR, "");
}

interface ParsedFinding {
  location: string;
  rule: string;
  fix?: string;
  detail: string;
  clipped: boolean;
}

/**
 * Parse one `<line>[:<column>]: ERROR [<rule>] <detail>` suffix. The explicit
 * fix is recognized from `[rule→replacement]` or a terminal `; fix: <replacement>`
 * in the RETAINED suffix, so a later budget clip cannot drop it.
 */
function parseFinding(text: string): ParsedFinding | undefined {
  const match = /^(\d+)(?::(\d+))?: ERROR \[([^\]]*)\](?:[ \t](.*))?$/.exec(text);
  if (match === null) return undefined;

  let clipped = false;
  let line = match[1];
  let column = match[2];
  if (line.length > MAX_LOCATION_DIGITS) {
    line = line.slice(0, MAX_LOCATION_DIGITS);
    clipped = true;
  }
  if (column !== undefined && column.length > MAX_LOCATION_DIGITS) {
    column = column.slice(0, MAX_LOCATION_DIGITS);
    clipped = true;
  }
  const location = column === undefined ? `L${line}` : `L${line}:${column}`;

  let rule = match[3];
  const boundedRule = clipChars(rule, MAX_RULE_CHARS);
  rule = boundedRule.text;
  clipped = clipped || boundedRule.clipped;

  let detail = match[4] ?? "";
  let fix: string | undefined;

  const bracket = /\[([^[\]]+)→([^[\]]*)\]/.exec(detail);
  if (bracket !== null) {
    fix = bracket[2];
    detail = `${detail.slice(0, bracket.index)}${detail.slice(bracket.index + bracket[0].length)}`;
  } else {
    const terminal = /;\s*fix:\s*/g;
    let last: RegExpExecArray | null = null;
    for (let found = terminal.exec(detail); found !== null; found = terminal.exec(detail)) {
      last = found;
    }
    if (last !== null) {
      fix = detail.slice(last.index + last[0].length).trim();
      detail = detail.slice(0, last.index);
    }
  }
  detail = detail.trim();

  if (fix !== undefined) {
    fix = fix.trim();
    if (fix.length > MAX_FIX_CHARS) {
      fix = `${clipChars(fix, MAX_FIX_CHARS).text} [truncated]`;
      clipped = true;
    }
  }

  return { location, rule, fix, detail, clipped };
}

function finalizeLine(scanner: LineScanner): void {
  if (scanner.findingText !== undefined || !scanner.matched || scanner.overflow) return;
  if (scanner.suffixBytes === 0) return;
  let bytes = Buffer.from(scanner.suffix);
  if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0d) bytes = bytes.subarray(0, -1);
  const text = stripAnsiSgr(bytes.toString("utf8"));
  if (parseFinding(text) !== undefined) scanner.findingText = text;
}

function scanByte(scanner: LineScanner, byte: number): void {
  if (byte === 0x0a) {
    finalizeLine(scanner);
    scanner.prefixOffset = 0;
    scanner.matched = false;
    scanner.dead = false;
    scanner.overflow = false;
    scanner.suffix = [];
    scanner.suffixBytes = 0;
    return;
  }
  if (scanner.dead) return;
  if (!scanner.matched) {
    if (byte === scanner.prefix[scanner.prefixOffset]) {
      scanner.prefixOffset += 1;
      if (scanner.prefixOffset === scanner.prefix.length) scanner.matched = true;
    } else {
      scanner.dead = true;
    }
    return;
  }
  if (scanner.overflow) return;
  // A tail longer than the retained suffix is not a parseable finding; discard
  // it through the next LF instead of retaining an arbitrary prefix of it.
  if (scanner.suffixBytes >= FINDING_SUFFIX_MAX_BYTES) {
    scanner.overflow = true;
    return;
  }
  scanner.suffix.push(byte);
  scanner.suffixBytes += 1;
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
  for (const byte of chunk) scanByte(stream.scanner, byte);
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

interface DiagnosticBuild {
  diagnostic?: string;
  truncated: boolean;
}

/**
 * The complete serialized rejection line the CLI prints, including the
 * transport `statusCode` suffix and its trailing LF. Measured with the LONGER
 * `truncated:false` spelling so a final `true` can never exceed the ceiling.
 */
function rejectionSerializedBytes(diagnostic: string | undefined, exitCode: number): number {
  const result = {
    success: false,
    error: OUTBOUND_LINT_REJECTED_ERROR,
    code: OUTBOUND_LINT_REJECTED,
    data: {
      exitCode,
      truncated: false,
      ...(diagnostic === undefined ? {} : { diagnostic }),
    },
    statusCode: RESERVED_STATUS_CODE,
  };
  return Buffer.byteLength(JSON.stringify(result), "utf8") + 1;
}

/** Clip `text` to the longest code-point prefix the predicate accepts. */
function clipToFit(
  text: string,
  fits: (candidate: string) => boolean,
): { text: string; clipped: boolean } {
  if (fits(text)) return { text, clipped: false };
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(chars.slice(0, middle).join(""))) low = middle;
    else high = middle - 1;
  }
  return { text: chars.slice(0, low).join(""), clipped: true };
}

/**
 * Decoded raw fallback lines of one check, deduped on RAW bytes across both
 * streams (stdout first), with lines already rendered as a recognized finding
 * omitted.
 */
function remainingRawLines(state: CheckState, rendered: ReadonlySet<string>): string[] {
  const prefix = state.stdout.scanner.prefix;
  // Only findings that were actually rendered are omitted; a line that looks
  // like a finding but was not selected still belongs to the fallback output.
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const stream of [state.stdout, state.stderr]) {
    for (const line of splitRawLines(stream)) {
      const key = line.toString("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      if (line.length >= prefix.length && line.subarray(0, prefix.length).equals(prefix)) {
        const suffix = line.subarray(prefix.length).toString("utf8").replace(/\r$/, "");
        const clean = stripAnsiSgr(suffix);
        if (rendered.has(clean)) continue;
        const finding = line.length - prefix.length <= FINDING_SUFFIX_MAX_BYTES
          ? parseFinding(clean)
          : undefined;
        if (finding !== undefined) {
          lines.push(
            `${finding.location} ${finding.rule}: ${finding.detail}${
              finding.fix === undefined ? "" : ` (fix: ${finding.fix})`
            }`,
          );
          continue;
        }
        if (/^\d+(?::\d+)?: WARN /.test(clean)) continue;
      }
      lines.push(line.toString("utf8"));
    }
  }
  return lines;
}

function buildDiagnostic(states: readonly CheckState[], exitCode: number): DiagnosticBuild {
  const rejecting = states.filter(
    (state) => state.exitCode !== undefined && state.exitCode !== 0,
  );
  let lost = false;
  for (const state of rejecting) {
    finalizeLine(state.stdout.scanner);
    finalizeLine(state.stderr.scanner);
    lost = lost || state.stdout.dropped || state.stderr.dropped;
  }

  const fits = (candidate: string | undefined): boolean =>
    rejectionSerializedBytes(candidate, exitCode) <= RESULT_MAX_BYTES;

  const primaries: Array<
    RecognizedFinding & { readonly text: string; readonly state: CheckState }
  > = [];
  for (const state of rejecting) {
    const label = clipChars(state.label, MAX_CHECKER_LABEL_CHARS);
    if (label.clipped) lost = true;
    const text = state.stdout.scanner.findingText ?? state.stderr.scanner.findingText;
    if (text === undefined) continue;
    const parsed = parseFinding(text);
    if (parsed === undefined) continue;
    if (parsed.clipped) lost = true;
    primaries.push({
      label: label.text,
      text: stripAnsiSgr(text),
      state,
      ...parsed,
    });
  }

  if (primaries.length === 0) {
    const lines: string[] = [];
    for (const state of rejecting) {
      const rawLines = remainingRawLines(state, new Set());
      if (rawLines.length === 0) continue;
      const label = clipChars(state.label, MAX_CHECKER_LABEL_CHARS).text;
      const header = `[${label}]`;
      if (fits([...lines, header].join("\n"))) lines.push(header);
      else {
        lost = true;
        continue;
      }
      for (const raw of rawLines) {
        if (fits([...lines, raw].join("\n"))) {
          lines.push(raw);
          continue;
        }
        const clipped = clipToFit(raw, (value) => fits([...lines, value].join("\n")));
        if (clipped.text.length > 0) lines.push(clipped.text);
        lost = true;
        break;
      }
    }
    if (lines.length === 0) return { truncated: lost };
    return { diagnostic: lines.join("\n"), truncated: lost };
  }

  const headerFor = (finding: RecognizedFinding, fix: string | undefined): string =>
    `[${finding.label}] ${finding.location} ${finding.rule}${
      fix === undefined ? "" : ` (fix: ${fix})`
    }`;
  const selected: Array<{
    finding: RecognizedFinding & { readonly text: string; readonly state: CheckState };
    header: string;
  }> = [];
  // Phase 1: reserve every checker's location and rule. A later bare header
  // must never be crowded out by an earlier finding's fix.
  for (const finding of primaries) {
    const base = headerFor(finding, undefined);
    if (!fits([...selected.map((entry) => entry.header), base].join("\n"))) {
      lost = true;
      continue;
    }
    selected.push({ finding, header: base });
  }
  // Phase 2: allocate fixes against the complete selected header set, so the
  // fix budget is the bytes left after every bare finding is reserved.
  for (const [index, entry] of selected.entries()) {
    if (entry.finding.fix === undefined) continue;
    const replaceHeader = (fix: string | undefined): string[] =>
      selected.map((current, position) =>
        position === index ? headerFor(entry.finding, fix) : current.header
      );
    if (fits(replaceHeader(entry.finding.fix).join("\n"))) {
      entry.header = headerFor(entry.finding, entry.finding.fix);
    } else {
      const clipped = clipToFit(
        entry.finding.fix,
        (candidate) =>
          fits(replaceHeader(candidate.length === 0 ? undefined : candidate).join("\n")),
      );
      entry.header = headerFor(
        entry.finding,
        clipped.text.length === 0 ? undefined : clipped.text,
      );
      lost = true;
    }
  }
  const lines: string[] = selected.map((entry) => entry.header);
  for (let index = 0; index < selected.length; index++) {
    const { finding } = selected[index];
    if (finding.detail.length === 0) continue;
    const line = lines[index];
    const withDetail = (candidate: string): string[] => {
      const next = [...lines];
      next[index] = candidate.length === 0 ? line : `${line}: ${candidate}`;
      return next;
    };
    if (fits(withDetail(finding.detail).join("\n"))) {
      lines[index] = withDetail(finding.detail)[index];
      continue;
    }
    const clipped = clipToFit(
      finding.detail,
      (candidate) => fits(withDetail(candidate).join("\n")),
    );
    if (clipped.text.length > 0) lines[index] = `${line}: ${clipped.text}`;
    lost = true;
  }

  const renderedByState = new Map<CheckState, Set<string>>();
  for (const entry of selected) {
    const rendered = renderedByState.get(entry.finding.state) ?? new Set<string>();
    rendered.add(entry.finding.text);
    renderedByState.set(entry.finding.state, rendered);
  }
  for (const state of rejecting) {
    const rawLines = remainingRawLines(state, renderedByState.get(state) ?? new Set());
    if (rawLines.length === 0) continue;
    const label = `[${clipChars(state.label, MAX_CHECKER_LABEL_CHARS).text}]`;
    const first = rawLines[0];
    let firstLine: string | undefined;
    if (fits([...lines, label, first].join("\n"))) {
      firstLine = first;
    } else {
      const clipped = clipToFit(
        first,
        (candidate) => fits([...lines, label, candidate].join("\n")),
      );
      if (clipped.text.length > 0) {
        firstLine = clipped.text;
        lost = true;
      }
    }
    if (firstLine === undefined) {
      lost = true;
      continue;
    }
    lines.push(label, firstLine);
    for (const raw of rawLines.slice(1)) {
      if (fits([...lines, raw].join("\n"))) {
        lines.push(raw);
        continue;
      }
      const clipped = clipToFit(raw, (candidate) => fits([...lines, candidate].join("\n")));
      if (clipped.text.length > 0) lines.push(clipped.text);
      lost = true;
      break;
    }
  }

  return { diagnostic: lines.join("\n"), truncated: lost };
}

export function createOutboundLint(options: OutboundLintOptions): OutboundLint {
  const builtIns = options.builtIns === null ? null : [...options.builtIns];
  const extraChecks = options.extraChecks.filter(
    (check) => !OUTBOUND_LINT_RESERVED_EXTRAS.includes(check),
  );
  const daemonCwd = options.daemonCwd;
  const deadlineMs = options.deadlineMs ?? CHECK_DEADLINE_MS;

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
      // The converter reads strict UTF-8 and can silently skip a malformed
      // file with a zero exit, so the runner rejects it before any launch.
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let raw: string;
      try {
        raw = decoder.decode(buffer.subarray(0, bytesRead));
      } catch {
        return payloadFailure();
      }
      return { raw, path: realFile };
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

  function runChecks(
    payloadPath: string,
    acceptReview: boolean,
    scratchDir: string | undefined,
  ): Promise<OutboundLintRun> {
    const { promise, resolve } = Promise.withResolvers<OutboundLintRun>();
    const prefix = Buffer.from(`${payloadPath}:`, "utf8");
    if (builtIns === null) {
      resolve({ ok: false, result: unavailableResult() });
      return promise;
    }

    const builtInEnv = (builtin: OutboundLintBuiltin): Record<string, string> => ({
      ...builtin.env,
      ...(scratchDir === undefined ? {} : { TMPDIR: scratchDir }),
    });
    const builtInStates: CheckState[] = builtIns.map((builtin) => ({
      label: builtin.label,
      stage: "builtin",
      command: builtin.command,
      args: builtin.args(payloadPath, acceptReview),
      env: builtInEnv(builtin),
      detached: process.platform === "linux",
      done: false,
      unavailable: false,
      exitCode: undefined,
      stdout: { chunks: [], retainedBytes: 0, dropped: false, scanner: createScanner(prefix) },
      stderr: { chunks: [], retainedBytes: 0, dropped: false, scanner: createScanner(prefix) },
    }));
    const extraStates: CheckState[] = extraChecks.map((check) => ({
      label: basename(check),
      stage: "extra",
      command: check,
      args: check.endsWith(CONVERTER_SUFFIX)
        ? ["--check", "--lint-report", ...(acceptReview ? ["--accept-review"] : []), payloadPath]
        : extname(check) === ".py"
        ? ["--check", payloadPath]
        : [payloadPath],
      env: {},
      detached: false,
      done: false,
      unavailable: false,
      exitCode: undefined,
      stdout: { chunks: [], retainedBytes: 0, dropped: false, scanner: createScanner(prefix) },
      stderr: { chunks: [], retainedBytes: 0, dropped: false, scanner: createScanner(prefix) },
    }));
    const states: readonly CheckState[] = [...builtInStates, ...extraStates];

    let settled = false;
    let cursor = 0;
    let extrasStarted = false;
    const deadline: { timer?: ReturnType<typeof setTimeout> } = {};
    let deadlineAt = 0;

    const aggregate = (): OutboundLintRun => {
      if (states.some((state) => state.unavailable)) {
        return { ok: false, result: unavailableResult() };
      }
      const failing = states.find((state) => state.exitCode !== 0);
      if (failing === undefined) return { ok: true };

      const { diagnostic, truncated } = buildDiagnostic(states, failing.exitCode ?? 1);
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

    const killState = (state: CheckState): void => {
      const child = state.child;
      if (child === undefined) return;
      try {
        if (state.detached && child.pid !== undefined && process.platform === "linux") {
          // A Bash helper can outlive its leader and keep a pipe open, so the
          // whole built-in process group must be signalled.
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // A missing group or already-exited child cannot change settlement.
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const expire = (): void => {
      if (settled) return;
      for (const state of states) {
        if (state.done) continue;
        state.done = true;
        state.unavailable = true;
        killState(state);
      }
      finish({ ok: false, result: unavailableResult() });
    };

    const maybeFinish = (): void => {
      if (states.every((state) => state.done)) {
        finish(aggregate());
      }
    };

    const afterSettle = (state: CheckState): void => {
      if (state.stage === "builtin") advance();
      else maybeFinish();
    };

    const settleUnavailable = (state: CheckState): void => {
      if (state.done) return;
      state.done = true;
      state.unavailable = true;
      killState(state);
      afterSettle(state);
    };

    function launch(state: CheckState): void {
      let child: ChildProcess;
      try {
        child = spawn(state.command, state.args, {
          cwd: daemonCwd,
          env: state.env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          detached: state.detached,
        });
      } catch {
        settleUnavailable(state);
        return;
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
        if (performance.now() >= deadlineAt) {
          expire();
          return;
        }
        if (signal !== null || typeof code !== "number") {
          settleUnavailable(state);
          return;
        }
        state.done = true;
        state.exitCode = code;
        afterSettle(state);
      });
    }

    function advance(): void {
      if (settled) return;
      if (performance.now() >= deadlineAt) {
        expire();
        return;
      }
      if (cursor < builtInStates.length) {
        const state = builtInStates[cursor];
        cursor += 1;
        launch(state);
        return;
      }
      if (!extrasStarted) {
        extrasStarted = true;
        for (const state of extraStates) {
          if (performance.now() >= deadlineAt) {
            expire();
            return;
          }
          launch(state);
        }
      }
      maybeFinish();
    }

    // ONE timer per run, armed immediately before the first launch so a
    // failed spawn plus a hanging peer still resolves within the deadline.
    deadlineAt = performance.now() + deadlineMs;
    deadline.timer = setTimeout(expire, deadlineMs);
    advance();
    return promise;
  }

  async function run(source: OutboundLintSource, acceptReview = false): Promise<OutboundLintRun> {
    if (builtIns === null) {
      return { ok: false, result: unavailableResult() };
    }

    let scratchDir: string | undefined;
    let payloadPath: string;

    try {
      const needsScratch = builtIns.length > 0 || source.path === undefined;
      if (needsScratch) {
        scratchDir = await fsp.mkdtemp(join(tmpdir(), "air-outbound-lint-"));
        await fsp.chmod(scratchDir, 0o700);
      }
      if (source.path === undefined) {
        payloadPath = join(scratchDir!, "payload.md");
        await fsp.writeFile(payloadPath, source.raw, { mode: 0o600, encoding: "utf8" });
      } else {
        payloadPath = source.path;
      }

      return await runChecks(payloadPath, acceptReview, scratchDir);
    } catch {
      // Setup failure after mkdtemp still falls through the finally cleanup.
      return { ok: false, result: unavailableResult() };
    } finally {
      if (scratchDir !== undefined) {
        try {
          await fsp.rm(scratchDir, { recursive: true, force: true });
        } catch {
          // Cleanup failure cannot replace the settled result.
        }
      }
    }
  }

  return { readSource, run };
}
