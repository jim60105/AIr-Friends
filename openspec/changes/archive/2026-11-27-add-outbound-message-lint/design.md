# Design

## Context

The three covered skills already receive their text through the agent's payload file: `send-reply`, `edit-reply`, and `send-file` read `{workspace}/tmp/{sessionId}/reply.md` or `caption.md` in the skill CLI, then post the text to the Skill API. The Skill API handler is therefore the last trusted point before the platform adapter, but today it only sees the posted string. A pre-delivery checker must run on the bytes the agent can still edit, and delivery must use the same bytes so a pass and a send cannot disagree.

The operator's real checkers are file-oriented shell and Python scripts, not stdin filters. Their measured behavior drives the invocation contract below.

Use [Outbound Message Lint](../../../docs/superpowers/specs/2026-11-27-outbound-message-lint-design.md) for the human-reviewed operator interface, checker rationale, and agent guidance.

## Goals / Non-Goals

Goals: one server-owned checker pipeline shared by `send-reply`, `edit-reply`, and `send-file` captions on Discord and Misskey; check the agent's staged file once, before any platform mutation; deterministic invocation without probing; bounded diagnostics; unchanged delivery accounting and privacy boundaries.

Non-goals: reactions, attachment contents, Email, other platforms, shell syntax, automated rewriting, server-side retry loops, checker sandboxing, and any second configuration surface.

## Decisions

### Operator interface

Add to `src/types/config.ts`:

```ts
export interface OutboundLintConfig {
  /** Ordered absolute checker paths. Omitted disables outbound linting. */
  checks?: string[];
}

export interface SkillsConfig {
  sendFile?: SendFileSkillConfig;
  outboundLint?: OutboundLintConfig;
}
```

Validate the merged YAML at the end of `validateConfig` in `src/core/config-loader.ts` with one helper `validateOutboundLintConfig(skills)`:

- `skills.outboundLint` absent, or `checks` absent: disabled, no error.
- `skills.outboundLint` present and not a non-array object, `null` included: `throw new ConfigError(ErrorCode.CONFIG_INVALID, "skills.outboundLint must be a mapping", { field: "skills.outboundLint" })`.
- `checks` present and not a non-empty array: `ConfigError(ErrorCode.CONFIG_INVALID, "skills.outboundLint.checks must be a non-empty array", { field: "skills.outboundLint.checks" })`.
- For each element: `typeof value !== "string"`, `value.length === 0`, `value.includes("\0")`, or `!isAbsolute(value)` → `ConfigError(ErrorCode.CONFIG_INVALID, "skills.outboundLint.checks[<i>] must be a non-empty absolute path without NUL", { field: "skills.outboundLint.checks", index: i })`.
- Never call `access`, `stat`, `existsSync`, `which`, or spawn during validation. A checker that disappears is a delivery-time `SKILL_OUTBOUND_LINT_UNAVAILABLE`.
- Do not add any `ENV_MAPPINGS` entry in `src/utils/env.ts`.

The array is ordered: it defines the reported `exitCode` and the diagnostic block order. Execution is concurrent, not sequential.

### Payload source

Add `src/skills/outbound-lint.ts` with these exports (verbatim contracts; workers must not rename fields):

```ts
export const OUTBOUND_PAYLOAD_MAX_BYTES = 16 * 1024;

export const OUTBOUND_LINT_REJECTED = "SKILL_OUTBOUND_LINT_REJECTED";
export const OUTBOUND_LINT_UNAVAILABLE = "SKILL_OUTBOUND_LINT_UNAVAILABLE";
export const OUTBOUND_PAYLOAD_INVALID = "SKILL_OUTBOUND_PAYLOAD_INVALID";

export interface OutboundLintSource {
  /** Raw payload text exactly as staged or posted. */
  raw: string;
  /** Real path of the staged payload file; absent for the text fallback. */
  path?: string;
}

export type OutboundLintRead = OutboundLintSource | { failure: SkillResult };

export interface OutboundLint {
  readSource(input: {
    text: string;
    payloadPath: unknown;
    /** Trusted workspace `tmp/` root; the staging root must stay under it. */
    workspaceTmpRoot: string;
    stagingRoot: string;
  }): Promise<OutboundLintRead>;
  run(source: OutboundLintSource): Promise<{ ok: true } | { ok: false; result: SkillResult }>;
}

export function createOutboundLint(
  checks: readonly string[],
  daemonCwd: string,
): OutboundLint;
```

`OUTBOUND_PAYLOAD_MAX_BYTES` rationale: Discord caps at 2,000 characters and Misskey at 3,000 (`capabilities.maxMessageLength`). At most four UTF-8 bytes per character, the largest deliverable raw payload is 12,000 bytes; 16 KiB admits that plus tag syntax the normalizer removes. The cap is platform-independent and testable without a platform adapter.

`readSource` behavior:

1. `payloadPath === undefined` → return `{ raw: text }`. No file is touched here; `run` creates the fallback file.
2. `typeof payloadPath !== "string"`, `payloadPath.length === 0`, or `!isAbsolute(payloadPath)` → payload failure.
3. Anchor the staging root under the trusted workspace temp root: `realTmpRoot = await fsp.realpath(workspaceTmpRoot)` and `realStaging = await fsp.realpath(stagingRoot)`. Require `realStaging === realTmpRoot || realStaging.startsWith(realTmpRoot + sep)`. A redirected session directory is a payload failure even when the file itself is under the redirect.
4. Canonicalize the file: `realFile = await fsp.realpath(payloadPath)`, then require `realFile === realStaging || realFile.startsWith(realStaging + sep)`. A failure of any realpath (`ENOENT`, `EACCES`, `ELOOP`) or a sibling-prefix escape is a payload failure.
5. Open the resolved real path once with `const handle = await fsp.open(realFile, "r")`. From that handle: `const stat = await handle.stat()`; not `.isFile()` or `stat.size > OUTBOUND_PAYLOAD_MAX_BYTES` → payload failure. Read at most `OUTBOUND_PAYLOAD_MAX_BYTES + 1` bytes from offset 0 into a `Buffer`; `bytesRead > OUTBOUND_PAYLOAD_MAX_BYTES` → payload failure (the file grew after the stat). Decode only the bytes read. Close the handle in `finally`; an open or read error is a payload failure.
6. Return `{ raw, path: realFile }`. This is the server's only read; `run` passes `realFile` to the checkers and the handler normalizes `raw`. Validation and read share one descriptor, so the size cap applies to the bytes actually read.

The payload failure is one fixed result (no checker output, no data):

```ts
{
  success: false,
  error: "The outbound payload file could not be used; nothing was sent. Write the text " +
    "to a file under this session's staging directory and pass its absolute path, then call " +
    "this skill again.",
  code: OUTBOUND_PAYLOAD_INVALID,
}
```

The caller passes `workspaceTmpRoot: context.workspace.tmpPath` and `stagingRoot: sessionStagingDir(context.workspace, context.sessionId)` from `src/core/session-staging.ts`. `sessionId` is the Skill API session id already in `SkillContext`; when it is absent, `sessionStagingDir` returns the workspace `tmp` root, so both roots coincide and the workspace-wide legacy staging form is accepted. A path parameter is never authority without the anchored root check.

### Check execution

`createOutboundLint` captures `daemonCwd` once and closes over the validated `checks`. `run`:

1. If `source.path` is absent, create the private fallback: `dir = await fsp.mkdtemp(join(tmpdir(), "air-outbound-lint-"))` (0700 by default), `path = join(dir, "payload.md")`, `await fsp.writeFile(path, source.raw, { mode: 0o600, encoding: "utf8" })`. Remove `dir` recursively in `finally`, whether the check passes, rejects, or fails.
2. Spawn every check before awaiting any:

```ts
spawn(check, extname(check) === ".py" ? ["--check", path] : [path], {
  cwd: daemonCwd,
  env: {},
  shell: false,
  stdio: ["ignore", "pipe", "pipe"],
});
```

`stdio[0]` is `"ignore"`: there is no stdin mode anywhere, including the `.py` path. No `PATH`, session token, workspace path, or agent value reaches `env`; an absolute shebang interpreter is required by the operator's scripts, and the shell scripts use absolute tool paths or shell builtins.

3. Arm ONE timer per `run` for `CHECK_DEADLINE_MS = 5_000` BEFORE launching checks. It stays armed until the aggregate settles, including after an early spawn failure, so a failed spawn plus a hanging peer still resolves within five seconds. Clear it only when the aggregate settles.
4. Capture each stream independently: on `data`, append up to `DIAGNOSTIC_LIMIT_BYTES` (4,096) bytes per stream, count dropped bytes, and keep draining without retaining more. Install `error` handlers before any data can arrive; a late event after that check settled is ignored.
5. Each check settles exactly once. Normal settlement requires `close` after both streams end with a numeric exit code. A spawn error or a stream `error` settles that check as unavailable, best-effort `SIGKILL`s it if it is still running, and destroys both streams. The aggregate resolves when every check has settled or when the deadline fires.
6. On deadline: for each still-unsettled check call `child.kill("SIGKILL")`, destroy both streams, mark it timed out, and resolve immediately. Kill and teardown are best-effort and cannot prevent settlement. Do not await `close`, pipe EOF, or a second timer. A check that exited but whose helper keeps a pipe open is not settled; the deadline resolves it as unavailable.
7. A check that reports `error`, a `signal`, or a missing numeric exit code is unavailable. A normal numeric exit code is an exit.
8. Precedence: any unavailable check makes the whole result `SKILL_OUTBOUND_LINT_UNAVAILABLE`, even when another check exited nonzero or zero. Otherwise, any nonzero exit makes the whole result `SKILL_OUTBOUND_LINT_REJECTED`. Only all-zero exits pass. A failed `spawn` never becomes a pass.
9. Fallback setup failures (`mkdtemp`, `writeFile`) return the unavailable result with the fixed error and no exception text. `finally` cleanup is wrapped so a cleanup failure cannot replace the settled result.

### Aggregation and result shape

Only rejection carries data. Build the failed `SkillResult` literal in this key order so the serialized canonical line is stable:

```ts
{
  success: false,
  error: OUTBOUND_LINT_REJECTED_ERROR,
  code: OUTBOUND_LINT_REJECTED,
  data: {
    exitCode,          // first nonzero check, configured order
    truncated,         // capture overflow or combined-diagnostic clipping
    ...(diagnostic === undefined ? {} : { diagnostic }),
  },
}
```

`OUTBOUND_LINT_REJECTED_ERROR` is fixed and contains no checker output:

> `The outbound message checker rejected the staged text; nothing was sent. Revise the text in the same payload file and call this skill again in this turn.`

`SKILL_OUTBOUND_LINT_UNAVAILABLE` is `{ success: false, error, code }`, no `data`, with fixed text:

> `The outbound message checker could not run; nothing was sent. Do not rewrite the text blindly — report the unavailable or misconfigured checker.`

Diagnostic rendering:

- Split each captured stream on the `0x0A` byte, strip one trailing `0x0D`, drop empty lines, and dedupe on the RAW line bytes (first occurrence wins) before decoding, so two distinct invalid sequences cannot collapse. Decode the retained lines with `Buffer.toString("utf8")` (replacement for malformed bytes).
- For each check in configured order, emit a block only when it has at least one retained line: `[<configured check path>]`, then the stdout lines, then the stderr lines. A silent check emits no label.
- Join blocks with `\n`. Walk the joined text line by line: append a whole line plus its separator only while the accumulated UTF-8 byte count stays `<= 4_096`. Stop before the first line that would exceed the budget; if the FIRST line alone exceeds it, clip that line at the last complete code point that fits. `truncated = true` when any stream dropped bytes or the joined text was clipped.
- If no check produced a retained line, omit `diagnostic` entirely.

The CLI prints the whole result as one JSON line on stdout (`outputResult` → `console.log(JSON.stringify(result))`). `executeSkillRequest` appends `statusCode`, so the complete line is:

```json
{"success":false,"error":"<fixed rejected error>","code":"SKILL_OUTBOUND_LINT_REJECTED","data":{"exitCode":<int>,"truncated":<bool>,"diagnostic":"<text>"},"statusCode":400}
```

`diagnostic` is absent when no checker emitted a retained line. The unavailable form is
`{"success":false,"error":"<fixed unavailable error>","code":"SKILL_OUTBOUND_LINT_UNAVAILABLE","statusCode":400}`.
Both fixed errors contain no double quote or backslash, so the captured `error` value is compared literally after structural matching.

### Handler boundaries

`ReplyHandler` gains an optional constructor parameter `outboundLint?: OutboundLint`; `FileHandler` gains a second optional parameter `outboundLint?: OutboundLint`. `SkillRegistry` receives the runner as its final optional constructor argument and passes it to both handlers. `AgentCore` constructs it exactly once:

Add `messageFilePath?: string` to `SendReplyParams` and `EditReplyParams` in `src/skills/types.ts`. `send-file` reads the untyped `parameters.captionFilePath` like its existing `parameters.caption`.

```ts
const outboundLint = config.skills?.outboundLint?.checks
  ? createOutboundLint(config.skills.outboundLint.checks, process.cwd())
  : undefined;
```

`process.cwd()` is the daemon composition cwd; no skill context, workspace, or session value may supply it.

A shared private predicate applies the platform gate: `context.platformAdapter.platform === "discord" || === "misskey"`. Both are the only adapters with `maxMessageLength` 2,000/3,000 in this repository; Email and every other adapter bypass linting.

`handleSendReply` in `src/skills/reply-handler.ts`, after the existing message validation and before `sendReply`:

```ts
let formattedMessage = unescapeNewlines(stripXmlTags(params.message));
if (this.outboundLint && isCoveredPlatform(context)) {
  const source = await this.outboundLint.readSource({
    text: params.message,
    payloadPath: params.messageFilePath,
    workspaceTmpRoot: context.workspace.tmpPath,
    stagingRoot: sessionStagingDir(context.workspace, context.sessionId),
  });
  if ("failure" in source) return source.failure;
  if (source.raw.trim().length === 0) {
    return { success: false, error: "Message cannot be empty" };
  }
  formattedMessage = unescapeNewlines(stripXmlTags(source.raw));
  const lint = await this.outboundLint.run(source);
  if (!lint.ok) return lint.result;
}
```

`handleEditReply`, after the existing messageId, target-authorization, and message validation, and before `fetchMessage`:

1. Resolve the source exactly as above, reject a blank authoritative raw draft with the existing "Message cannot be empty" error, and derive `formattedMessage` from `source.raw`.
2. Keep the existing `fetchMessage` + unchanged-content comparison, including its own `try/catch` that treats a fetch failure as "proceed". On unchanged content, return the existing error without running a checker and without touching the platform.
3. After the comparison (outside the fetch `try/catch`, so a fetch failure still reaches the check and a lint failure is never swallowed), run `this.outboundLint.run(source)`. On failure return the result; the target, thread anchor, and `lastSentMessageId` are untouched.

`handleSendFile`, in `src/skills/file-handler.ts`, after the aggregate size check and before the first attachment `fsp.readFile`:

1. Move the existing caption normalization (`caption !== undefined ? unescapeNewlines(stripXmlTags(caption)) : undefined`) here from step 7.
2. When linting applies AND either a caption or a `captionFilePath` was supplied, resolve the source with `text: caption ?? ""` and `payloadPath: parameters.captionFilePath`, then derive the batch caption from `source.raw`. A supplied path is always validated, even when the posted caption is empty; the file is authoritative.
3. Run the checker once for the batch only when that authoritative normalized caption has `length > 0`. On failure return the result before any attachment byte read or adapter call.
4. Pass the same normalized caption to `sendFile`. Neither a caption nor a path supplied, or an authoritative normalized caption of `""`, bypasses linting; whitespace-only captions are non-empty and are checked, matching the existing pipeline that preserves them.

A mismatched posted text and staged file is resolved in favor of the file for replies, edits, and captions; the posted field is only the text-only fallback. A blank authoritative reply draft is rejected by the existing empty-message rule rather than by a checker.

No handler calls its local `markReplySent`, increments metrics, or builds success data on a lint failure. The Skill API's existing post-execution code rolls back the reserved send-file slot because the result is unsuccessful and carries no `filesCount`; edit counts increment only on success. Existing cache keys include `messageFilePath`/`captionFilePath` and the script re-posts edited text, so a revised draft is a distinct request. No new retry loop exists.

### Reply delivery reservation

`executeSkillRequest` in `src/skill-api/server.ts` currently sets `replySent` before executing `send-reply` and unconditionally clears it when the handler returns a failure. With a check in front of delivery, two distinct requests can overlap: request A succeeds, then request B (a lint rejection) clears A's delivered flag. A rejection must not set `replySent`, and a failure must never clear a confirmed delivery.

Change the accounting to publish-only:

1. Keep the existing session-existence 404, reply-count limit, and attempt increment before execution. Replace the pre-execution `markReplySent` call with `this.sessionRegistry.has(sessionId)`; a missing session returns the same 404 without publishing anything.
2. Do not reserve the published flag before execution.
3. After execution, call `markReplySent(sessionId)` when `result.success` is true OR the existing email accounting reports a consumed submission slot. Leave the flag untouched otherwise. If publishing a confirmed delivery returns `false` because the session disappeared mid-execution, log a warning and still return the already-delivered response unchanged.
4. Remove the failure-path `unmarkReplySent` branch and the now-unused `SessionRegistry.unmarkReplySent` method (update its two test-double stubs).

Nothing reads `SessionRegistry.hasReplySent` during execution; the orchestrator's missing-response check uses the handler's own `replyHandler.hasReplySent`, which is still set only on adapter success. Email behavior is preserved because a recorded submission still publishes the flag, and an unknown/failed submission leaves it false. The reply-count gate and doom-loop attempts are unchanged.

### Skill CLI handoff

Add to `skills/lib/payload.ts`:

```ts
export interface PayloadFile {
  content: string;
  /** Real path resolved and containment-checked against the staging directory. */
  path: string;
}

export async function readPayloadFile(
  args: string[],
  flagName: string,
  options: /* same option shape as readPayloadArg */,
): Promise<PayloadFile | undefined>;
```

`readPayloadFile` performs the existing flag parsing and `resolvePayloadPath` checks but does NOT delete the file. `readPayloadArg` becomes a thin wrapper: call `readPayloadFile`, best-effort `unlink(path)`, return `content`; behavior for every other skill is unchanged.

`skills/lib/client.ts` gains one snapshot helper and one optional argument, so the owning session and JWT are resolved once, before any asynchronous payload I/O:

```ts
export interface SkillCallIdentity {
  sessionId: string;
  jwt?: string;
}

/** Resolve owner + JWT once, or undefined when no SKILL_JWT_DIR is configured. */
export function snapshotSkillIdentity(): SkillCallIdentity | undefined;

export async function callSkillApi(
  apiUrl: string,
  skillName: string,
  sessionId: string,
  parameters: Record<string, unknown>,
  identity?: SkillCallIdentity,
): Promise<{ success: boolean; data?: unknown; error?: string }>;
```

When `identity` is supplied, `callSkillApi` uses its `sessionId` and JWT and never re-reads the pointer. `snapshotSkillIdentity` returns `undefined` when `SKILL_JWT_DIR` is unset, preserving the per-spawn unauthenticated test shape.

The three covered scripts switch to `readPayloadFile`:

- `send-reply`: post `{ message, messageFilePath: payload.path }`.
- `edit-reply`: post `{ messageId, message, messageFilePath: payload.path }`.
- `send-file`: post `captionFilePath: caption?.path` only when the optional `--caption-file` was supplied; keep `caption: caption?.content`.

They resolve `const identity = snapshotSkillIdentity()` first, pass `sessionId: identity?.sessionId ?? sessionId` with `requireSessionMatch: identity !== undefined` into `readPayloadFile`, and pass `identity` into `callSkillApi`. In shared mode a pointer that moves between identity resolution and the payload read fails with `SKILL_SESSION_UNRESOLVED` before any file is touched; the API call then carries the originally resolved owner and JWT. The advisory `--session-id` remains the per-spawn input.

After `outputResult(result)`, each script best-effort deletes `payload.path` only when `result.success === true`. A failed response (including both lint codes and `SKILL_OUTBOUND_PAYLOAD_INVALID`) leaves the file in place so the agent can edit the same path and rerun. A thrown transport error also leaves it in place.

`readPayloadFile` returns the real path (`resolvePayloadPath` already calls `realpathSync`), and the server re-validates containment, so a compromised client cannot widen the boundary.

The Skill API response type used by scripts already forwards `code` and `data` verbatim through `JSON.stringify`; no client change is needed.

### ACP failed-update projection

In `src/acp/client.ts`, before the generic failed-update branch in `sessionUpdate`, add `classifyOutboundLintToolUpdate(update)`:

- Candidate strings, in order: OMP `rawOutput.content` entries with `type === "text"` and string `text`; OpenCode `rawOutput.error`, `rawOutput.output`, `rawOutput.metadata.output` when strings; ACP `content` entries with `content.type === "text"` and string `content.text`.
- Split each candidate on `\r?\n`; only a line that starts at column 0 may match. Never search the whole serialized update for a code substring.
- Match a line with one structural prefix, then compare the captured `error` value literally against the exported fixed constant for the captured code. Import `OUTBOUND_LINT_REJECTED`, `OUTBOUND_LINT_UNAVAILABLE`, `OUTBOUND_LINT_REJECTED_ERROR`, and `OUTBOUND_LINT_UNAVAILABLE_ERROR` from `../skills/outbound-lint.ts`; both fixed errors contain no `"` or `\`.
- Prefix: `/^\{"success":false,"error":"([^"\\]*)","code":"(SKILL_OUTBOUND_LINT_(?:REJECTED|UNAVAILABLE))"(.*)$/`.
- `REJECTED` remainder, complete with no diagnostic: `^,"data":\{"exitCode":-?\d+,"truncated":(?:true|false)\}(?:,"statusCode":\d+)?\}$`.
- `REJECTED` remainder, complete with diagnostic: `^,"data":\{"exitCode":-?\d+,"truncated":(?:true|false),"diagnostic":"(?:[^"\\]|\\.)*"\}(?:,"statusCode":\d+)?\}$`.
- `REJECTED` remainder, clipped inside the diagnostic: `^,"data":\{"exitCode":-?\d+,"truncated":(?:true|false),"diagnostic":"(?:[^"\\]|\\.)*$` (the closing quote, braces, and `statusCode` may be absent).
- `UNAVAILABLE` remainder: `^(?:,"statusCode":\d+)?\}$`.
- Return `{ code }` for the first fully validated line. Anything else, including a near-match with a different error value, trailing text, or a mismatched shape, returns `undefined`.

When classified, log at ERROR with message `Tool call {id} failed (status: {status}, classification: {classification}, code: {code})` and exactly `{ id: update.toolCallId, status: update.status, classification: "outbound_lint", code }`. Do not attach `output`, `error`, `exitCode`, `fullUpdate`, or the update itself. The existing OMP interruption classification stays first; every other failed update keeps the current detailed branch, including a shell error that merely mentions a lint code.

Content alone cannot distinguish a real Skill API result from a tool that prints the exact same canonical line. The projection therefore trusts a fully validated canonical result on a failed update; it is a log-privacy projection, not an authorization decision.

### Privacy and sinks

Diagnostics live only in `SkillResult.data.diagnostic`, which is returned in the authenticated HTTP response. Existing sinks are already safe and must stay that way:

- `executeSkillRequest` logs only `success` and `result.error`; `error` is the fixed string.
- `skill_call` audit serializes `{ success, error? }` (plus email-only `code`), never `data`.
- The send-reply failure warning logs `result.error`.
- The CLI prints the result to stdout; the pinned runtimes capture command stdout/stderr as tool output, not daemon stderr.

Do not add a new logger call that serializes `data` or the raw text. The two new path parameters DO enter the existing non-email `skillParams` audit projection unhashed, exactly like today's `filePaths`; they are paths, not checker output, and that projection is unchanged. Success audit entries (`reply_sent`, `reply_edited`, `file_sent`) keep deriving hashes and lengths from the posted request fields, so they describe the request rather than the authoritative file when the two differ; this is existing behavior and is not extended.

### Measured checker behavior

These are facts about the operator's installed scripts, not assumptions; tests use local fixtures only:

- `writing-style-guideline/scripts/lint.sh` and `chinese-content-writing-guideline/scripts/lint.sh`: accept a FILE or `-`; exit 0 = no ERROR (warnings pass), 1 = at least one ERROR, 2 = usage/dependency; findings on stdout, one-line summary on stderr.
- `chinese-traditional-conversion/scripts/convert.py`: rejects `-`; uses `--stdin` or `--check PATH`; exit 0 = clean, 1 = review-only, 2 = must-fix, 3 = usage; reports on stderr; needs `python3` and its installed `assets/` directory.
- All three run under an empty environment on non-tty stdio; the shell scripts need GNU `grep -P`, `awk`, and `mktemp`.

Therefore `.py` receives `--check <path>` (report-only mode, never in-place conversion), every other extension receives the path positionally, and all three exit classes other than 0 block delivery. Exit 1 from `convert.py` is review-only but still nonzero, so it blocks; this is operator-intended.

### Documentation

- `config.example.yaml`: commented `outboundLint.checks` block under `skills:` with the three-path example and a "YAML only, omit to disable" note.
- `docs/reference/config-schema.md`: a `skills.outboundLint.checks` row (no environment variable, default unset) and a short section naming the extension argument convention and the empty-environment requirement.
- `.env.example` and `helm/values.yaml`: pointer comments next to the existing skill settings stating that outbound lint is configured only in YAML and no environment variable or chart value exists.
- Three `SKILL.md` files: same-turn revision after a rejection, report an unavailable checker instead of blind rewriting, and preserve the existing uncertain/partial-delivery rules.
- `CHANGELOG.md`: one Unreleased entry.

## Risks / Trade-offs

- Checkers run with daemon privileges, an empty environment, and no sandbox. A checker installed under the agent-writable skill root can be replaced by the agent, defeating the check. Recommend a read-only location or read-only mount for configured checkers.
- A broken checker stops covered sends and returns `SKILL_OUTBOUND_LINT_UNAVAILABLE`. Operators recover by repairing the checker or removing `checks`.
- Reading an agent-supplied path is a new server-side trust boundary. The anchored containment check (workspace temp root, realpath, boundary-safe prefix, descriptor regular-file/size/read validation) is the only defense; it must run before any checker or platform call. An agent that concurrently rewrites its staging tree can still race path resolution; the server's delivery buffer is read before the checkers start, so such a race can change what a checker sees but not what is delivered. This is not a sandbox.
- The ACP projection trusts a fully validated canonical lint line on a failed tool update. A tool that prints that exact line is indistinguishable by content; the projection only removes detail from the log, so a false positive cannot authorize or block anything.
- Normalization is the accepted gap: the checker sees the staged bytes, the platform receives `unescapeNewlines(stripXmlTags(bytes))`. Agents must stage plain text (no XML-like tags, no literal `\n` escapes) for the two to agree; a test pins the agreement for plain text, not for arbitrary markup.
- A single 5 s deadline bounds one send's added latency but can reject a slow checker. Checkers must finish well within five seconds.
- Partial file delivery and Misskey delete-and-recreate edits have irreversible platform effects; the check must remain before any upload, deletion, or replacement.

## Migration Plan

No migration is required. Omission disables checking and keeps the delivered text and platform behavior unchanged. To opt in, install the checkers and add `skills.outboundLint.checks`; to opt out, remove that key and restart. The CLI handoff is independent of the setting: it always retains the payload after a failed response (not only a lint failure) so a retry can reuse it, and still deletes it after success. Operators may therefore see `reply.md`/`caption.md` survive a failed turn until the session's staging directory is reclaimed.

## Review

The human-reviewed reference is [Outbound Message Lint](../../../docs/superpowers/specs/2026-11-27-outbound-message-lint-design.md). Its operator wording, agent guidance, and risk framing are reviewed by a human; automated tests assert only the mechanisms in the spec delta, never the prose.
