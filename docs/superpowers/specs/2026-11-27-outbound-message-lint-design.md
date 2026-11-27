# Outbound Message Lint

Status: human-reviewed design reference for `add-outbound-message-lint`. The operator interface, checker contract, scope, and risk framing were reviewed by the owner across three rounds. Automated tests assert the mechanisms in the OpenSpec delta, never this document's wording.

## Operator interface

```yaml
skills:
  outboundLint:
    checks:
      - /home/air/.agents/skills/writing-style-guideline/scripts/lint.sh
      - /home/air/.agents/skills/chinese-content-writing-guideline/scripts/lint.sh
      - /home/air/.agents/skills/chinese-traditional-conversion/scripts/convert.py
```

`checks` is an ordered array of absolute container paths. Omission disables the feature. There is no wrapper script, no argv in configuration, no per-entry option, no environment variable, and no Helm value. Startup validation rejects a present section that is not a mapping, and a present `checks` that is `null`, empty, not an array, or contains a non-string, empty, relative, or NUL-containing path. Loading never probes whether a checker exists or is executable; a missing checker fails at send time.

The order is the reporting order: the first failing checker's exit code is the reported one, and diagnostic blocks appear in this order. All checkers still run concurrently.

## What the checker sees: the agent's payload file

The agent writes outbound text to `{workspace}/tmp/{sessionId}/{name}.md` and passes that path to the skill CLI (`--message-file` for replies, `--caption-file` for captions). The CLI now also posts the resolved real path to the Skill API (`messageFilePath` / `captionFilePath`) alongside the text. The server checks that file before delivery, so diagnostics point at bytes the agent can still edit; the agent edits the same file and reruns the skill.

Before any checker runs, the server requires the path to be:

- absolute;
- inside `{workspace}/tmp/{sessionId}`, with the session directory itself required to resolve inside the workspace `tmp/` root, and both comparisons made on real paths so a symlink cannot redirect the boundary or reach a sibling session;
- an existing regular file;
- readable;
- at most 16 KiB. Both covered platforms cap messages at 2,000 (Discord) or 3,000 (Misskey) characters; at four UTF-8 bytes per character the largest deliverable raw payload is 12,000 bytes, so 16 KiB admits every deliverable text with room for markup the normalizer removes.

A violation returns `SKILL_OUTBOUND_PAYLOAD_INVALID` with a fixed, instructive error, runs no checker, and does not touch the platform. The server opens the resolved file once, validates its regular-file type and the size cap on that descriptor, and reads at most 16 KiB plus one byte from it. Checkers receive that path; delivery uses `unescapeNewlines(stripXmlTags(bytes))` from the same buffer, so there is no second read and no server copy. A supplied caption path is validated even when the posted caption is empty, and the file wins over the posted field; a blank reply or edit draft is rejected by the existing empty-message rule.

A direct API caller that posts only text keeps working: the runner writes the text to a private `0700` temporary directory as a `0600` `.md` file, checks it, and deletes the directory in `finally`.

Consequence: the checker sees the file exactly as written, while the platform receives the normalized form. Agents should stage plain text (no XML-like tags, no literal `\n` escapes) so the two agree; a test pins that agreement for plain text only.

After a rejected turn the payload file survives, because the CLI deletes it only after a successful response; any failed response retains it, even when linting is disabled. A successful send still consumes it. In shared-process mode the owning session and JWT are snapshotted before the payload is read, and a pointer that moves in between fails before any file is touched. Other skills keep their existing read-and-delete behavior.

## How checkers are invoked

Every configured check starts together, without a shell, with an empty environment, and with the daemon working directory captured once at startup. No session, workspace, agent, or request value reaches the environment or the command line. There is no stdin mode.

The argument convention is deterministic by extension, with no probing:

| Check path | Arguments |
| :--- | :--- |
| ends in `.py` | `--check <payloadPath>` |
| `.sh`, `.bash`, or any other extension | `<payloadPath>` |

The `.py` form selects `convert.py`'s report-only mode; its in-place conversion mode is never used.

## Pass, reject, unavailable

Delivery proceeds only when every check exits 0. Any nonzero exit returns `SKILL_OUTBOUND_LINT_REJECTED`; a launch failure, signal exit, fatal I/O error, or expiry of the one 5,000 ms deadline returns `SKILL_OUTBOUND_LINT_UNAVAILABLE`. An unavailable check never turns into a pass.

The 5,000 ms deadline covers the process and output drain. On expiry the runner sends `SIGKILL` to every still-running check, destroys the pipes, and settles without waiting for `close`, so a checker that leaves a helper holding a pipe cannot stall a send.

A rejection carries `data: { exitCode, truncated, diagnostic? }` in that order, with `exitCode` from the first failing check in configured order. Diagnostics merge both streams per check: both are captured, byte-identical lines are dropped, each non-empty block is labelled with its configured path, and the combined text is clipped to 4,096 UTF-8 bytes at a character boundary. `truncated` sits outside the diagnostic text. If no checker produced a retained line, `diagnostic` is omitted. An unavailable result carries no `data` and no partial output.

The agent-facing `error` never contains checker output. It is one fixed string per outcome: revise the staged text and retry after a rejection; report the unavailable or misconfigured checker after an execution failure; rewrite the payload under the staging directory after an invalid path.

Rejections do not mutate adapters, do not set `replySent`, `fileSent`, `lastSentMessageId`, or delivery anchors, and do not consume the one-success gates. The published reply-delivery flag is set only after a confirmed delivery (or a recorded email submission) and is never cleared by another request's failure, so an overlapping rejection cannot erase a successful reply. A rejection leaves the reserved send-file slot rolled back and does not increment the edit counter. Existing per-session attempt limits, deduplication, and doom-loop behavior remain authoritative. There is no server-side retry or rewrite loop.

## Scope

Checked: `send-reply`, `edit-reply` (after the unchanged-content short-circuit), and the `send-file` caption once per batch, after aggregate size validation and before any attachment byte is read — on Discord and Misskey only.

Not checked: reactions, attachment contents, Email, other platforms, shell syntax, automated rewriting, and any send outside these three skills. A file batch with an omitted or empty (`""`) normalized caption bypasses the check; a whitespace-only caption is non-empty and is checked, matching the existing pipeline that preserves it.

## Privacy

Diagnostics reach only the authenticated owning session's skill result. They are absent from daemon logs and `SessionAuditWriter` entries; the audit projection serializes `success`/`error` (and email-only `code`), never `data`. The CLI prints the result on stdout; the pinned OMP and OpenCode runtimes capture command output as tool output rather than daemon stderr.

A failed ACP tool update that carries a canonical lint result line is logged at ERROR with only the tool id, status, classification, and stable code. No raw output, error field, exit code, checker text, or serialized full update is attached. Recognition is line-anchored and field-ordered, matches the complete serialized result including its transport `statusCode` suffix or a diagnostic-clipped prefix, and requires the fixed error value; an ordinary shell failure that merely mentions a lint code, or any near-match, keeps its detailed log. Content alone cannot distinguish a tool that prints the exact canonical line, but the projection only removes log detail, so it cannot authorize or block anything.

## Operator checker facts

The interface was chosen around the installed checkers:

- Both `lint.sh` scripts accept a file or `-`, exit 0 when there is no ERROR (warnings pass), 1 for at least one ERROR, and 2 for usage/dependency failure; findings go to stdout and a one-line summary to stderr.
- `convert.py` rejects `-`, uses `--stdin` or `--check PATH`, exits 0 clean, 1 review-only, 2 must-fix, 3 usage; reports go to stderr; it needs `python3` and its installed `assets/` directory.
- All three run under an empty environment on non-tty stdio. The shell scripts need GNU `grep -P`, `awk`, and `mktemp`; their shebang interpreter and tool paths must be absolute.

Exit 1 from `convert.py` is review-only, but it is still nonzero and therefore blocks delivery. That is intended: the operator opted into the check.

## Risks

- Checkers are trusted code running with daemon privileges and an empty environment. They are not sandboxed. A checker installed under the agent-writable skill root can be replaced by the agent, defeating the check; use a read-only location or read-only mount.
- A broken checker stops every covered send and returns the unavailable error. Repair the checker or remove `checks` to recover.
- Reading an agent-supplied path is a new server-side trust boundary. The workspace-anchored containment check is the only defense and must run before any checker or platform call. An agent that concurrently rewrites its staging tree can still race path resolution; the delivery buffer is read before the checkers start, so such a race can change what a checker sees but not what is delivered.
- Normalization between checked bytes and delivered bytes is the one accepted gap. Plain-text staging closes it; arbitrary markup can make checker-visible text and delivered text differ.
- The single 5 s deadline bounds added latency but rejects slow checkers.

## Verification

Tests use local fixtures, never the operator's installed scripts. They cover configuration validation and the disabled path; the runner's extension-based argv, empty environment, fixed cwd, no stdin, concurrent start, all-zero pass, first-failing exit code, unavailable precedence, both-stream raw-byte dedupe, UTF-8 clipping, truncation, spawn failure, signal exit, and deadline kill with a helper holding a pipe; payload-path validation including a redirected session directory, symlink escape, sibling prefix, non-regular file, and oversize; the private text fallback and its cleanup; the CLI's identity snapshot, path posting, and success-only deletion; handler bypasses for Email, disabled lint, unchanged edits, and empty captions; and Skill API acceptance for all three skills on both platforms, both failure codes, unchanged gates and anchors, an overlapping success not erased by a rejection, a successful revised retry, and diagnostic absence from daemon logs and audit output.

## Human review

Reviewed by the owner on 2026-11-27. The review covered the operator interface, the staged-file check target, the hidden invocation and aggregation rules, the delivery scope, the recovery guidance, and the risks above. Changes to those decisions require a new review; changes to internal implementation detail do not.
