# Design

## Context

Reply and file handlers normalize outbound text before calling their platform adapters. The skill response already reaches the agent, while the Skill API owns attempt limits and delivery accounting.

Use [Outbound Message Lint](../../../docs/superpowers/specs/2026-11-27-outbound-message-lint-design.md) for human review of the operator and skill guidance. Keep that wording out of automated assertions.

## Goals / Non-Goals

Share one server-owned checker across the three covered skill operations. Preserve existing delivery accounting, platform behavior, and Email privacy boundaries.

Do not check reactions, attachment contents, Email, or sends outside the covered skills. Do not add shell syntax, automated rewriting, or a separate retry loop.

## Decisions

### Configuration and ownership

Add an optional `outboundLint?: { command?: string[] }` on `SkillsConfig` in `src/types/config.ts`. In `src/core/config-loader.ts`, validate the merged YAML in `validateConfig`. Omission of the command disables the feature. Reject a malformed section, a present non-array or empty array, a non-string element, an empty or relative executable path, or embedded NULs that cannot be passed in an argument vector. Use `ConfigError` with `ErrorCode.CONFIG_INVALID` and a field path. Preserve every argument as loaded, including empty strings. Do not probe executable availability during validation or add an environment-variable mapping.

Create one optional runner in `AgentCore` before `new SkillRegistry`, passing it as the final optional constructor argument. Give the same runner to `ReplyHandler` and to the conditionally constructed `FileHandler`. If configuration is absent, do not construct a runner. A CLI wrapper would miss direct API calls, and an adapter-level check would reach sends outside the approved scope.

### Delivery boundaries

Use the host-selected `context.platformAdapter.platform` to allow only `discord` and `misskey`. In `ReplyHandler.handleSendReply`, check `formattedMessage` immediately before `sendReply`. In `handleEditReply`, check it after the existing unchanged-content read and before `editMessage`. Keep the existing edit target authorization and thread anchor. A read-only `fetchMessage` is permitted and remains unchanged. Misskey edits can delete and recreate a note, so the check must precede the adapter's edit call.

In `FileHandler.handleSendFile`, move the existing `comment` normalization to after aggregate size validation and before the `fsp.readFile` loop. Check a defined, nonempty `comment` once for the entire batch and use the same `comment` for delivery. Do not change the normalization or drop whitespace-only captions that the existing pipeline preserves. A rejected batch reaches neither file-byte reads nor the adapter. Leave the existing stat, extension and path preflight in place. Do not change partial-delivery handling.

### Process lifecycle

Add `src/skills/outbound-lint.ts` with `createOutboundLintRunner(command, daemonCwd)`. Capture `process.cwd()` once at daemon composition, never from a skill context. Use `node:child_process.spawn(executable, args, { cwd, env: {}, shell: false, stdio: ["pipe", "pipe", "pipe"] })` and the absolute path from the validated vector. Send the normalized string as UTF-8 and end stdin without adding a newline. The empty environment avoids inheriting credentials; operators must supply a checker whose interpreter and dependencies work in that environment.

Install process and stream error handlers before writing input. Drain stdout and stderr concurrently until close, retaining the first 4,096 bytes per stream and tracking omitted bytes while discarding excess. Prefer stderr if any bytes were emitted; otherwise use stdout. Decode with replacement for malformed bytes and trim at a character boundary if necessary to stay within 4,096 UTF-8 bytes. Keep the truncation flag outside the text and set it if capture or decoded text was clipped. Status zero with no I/O failure permits delivery with the original text. Record an `EPIPE` from stdin and let the exit result or the deadline settle it. A normal nonzero exit is still rejection if the checker closed stdin early; a premature stdin close followed by status zero is unavailable.

Use one 5,000 ms deadline covering stdin, process exit and output drain. On timeout or a fatal I/O failure, settle once, kill a still-running checker with `SIGKILL`, destroy the pipes, and do not wait indefinitely for `close` or pipe EOF. Do not kill an already-exited process. Clear the timer on every settled path and keep error handlers active through cleanup. Launch, signal, timeout, and other execution failures return a generic unavailable result without exposing exceptions or partial output. The runner does not retry or deliver.

### Skill result and privacy

The runner accepts `text: string` and resolves to `undefined` for pass or a failed `SkillResult` for a block. Build the failed result with `success: false`, a stable `code`, and a fixed agent-facing `error` that confirms non-delivery. For `SKILL_OUTBOUND_LINT_REJECTED`, put `data: { exitCode: number; truncated: boolean; diagnostic?: string }` in the result in that field order and advise revising the staged text within existing limits. Omit `diagnostic` if neither stream emitted bytes. For `SKILL_OUTBOUND_LINT_UNAVAILABLE`, omit `data` and advise reporting the unavailable checker without blindly rewriting the draft.

Return the result before any platform success handling. `SkillAPIServer.executeSkillRequest` already rolls back reply and file reservations on a failure without delivery and updates edit IDs and anchors on success. Its audit and failure log projections serialize `error` separately from `data`; keep `error` free of checker output. Do not add delivery fields to lint failures. Keep gate thresholds, existing request deduplication, and orchestrator fallback behavior unchanged.

The three CLI scripts already print the complete result as JSON and exit nonzero on a failure, so no client or script code change is needed. Update their `SKILL.md` guidance to distinguish confirmed lint rejection from checker unavailability and ambiguous transport failures. Treat diagnostic text as data rather than agent instructions.

`ChatbotClient.sessionUpdate` logs `output`, `error`, and `fullUpdate` on failed tools. Project a failed lint tool update to ERROR severity with only tool ID, status, classification, and the stable lint code. Inspect only the runtime's textual result fields before attaching raw log fields. Use `rawOutput.content[].text` on OMP, and `rawOutput.error`, `rawOutput.output`, `rawOutput.metadata.output`, or ACP `content[].content.text` on OpenCode. Treat a line as a lint result when its JSON decodes to `success: false`, a lint code, and the corresponding data shape above. The CLI prints that JSON on its own line; runtime trailers can follow it. If an envelope clips that line inside the diagnostic, recognize the canonical line prefix through `data.exitCode`, `data.truncated`, and the opening of `data.diagnostic`, in serialized field order. Never search the whole update for a code substring. Keep unrelated failure logs and OMP interruption classification unchanged. In-progress and completed updates already log metadata only.

The pinned OpenCode [Bash tool][opencode-bash] captures command stdout and stderr as tool output, and its [ACP projection][opencode-acp] sends that result in a tool update. Pinned OMP's [Bash tool][omp-bash] captures command output in the result's text blocks, and its [ACP mapper][omp-acp] forwards the result as `rawOutput`. Neither path writes captured CLI output to the agent process's own stderr. Keep the CLI result on stdout and leave the daemon's separate engine-stderr logging alone. This protects system forwarding and recording of the lint result. Text the agent later writes or quotes independently is governed by existing model logging, so instruct the agent to use diagnostic data to revise the draft without quoting it back.

## Risks / Trade-offs

- A checker runs with server-side privileges. The environment and working directory controls are not a sandbox. Deploy only a trusted executable and dependencies, and configure the checker to treat stdin as untrusted data.
- A broken checker can stop covered sends. Return an unavailable error and let operators recover by repairing the executable or removing the configuration.
- Partial file delivery and Misskey delete-and-recreate edits have platform side effects. Check before any upload, deletion, or replacement.

## Migration Plan

No migration is required. Install the executable and configure the command to opt in. Remove the command to restore the original behavior.

[opencode-bash]: https://github.com/anomalyco/opencode/blob/v1.18.21/packages/core/src/tool/bash.ts
[opencode-acp]: https://github.com/anomalyco/opencode/blob/v1.18.21/packages/opencode/src/acp/tool.ts
[omp-bash]: https://github.com/can1357/oh-my-pi/blob/v18.6.1/packages/coding-agent/src/tools/bash.ts
[omp-acp]: https://github.com/can1357/oh-my-pi/blob/v18.6.1/packages/coding-agent/src/modes/acp/acp-event-mapper.ts
