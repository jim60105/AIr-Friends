# Design

## Context

`src/core/agent-core.ts` creates `OutboundLint` only if `config.skills?.outboundLint?.checks` exists. `src/skills/outbound-lint.ts` currently starts every configured checker in one concurrent batch. It captures bounded output, waits for `close` (exit and pipe drain), and aggregates after all checks settle or the deadline fires. `src/core/config-loader.ts`, `src/utils/env.ts`, and the Helm Secret and Deployment templates already validate and transport the operator's ordered list.

`Containerfile` copies the tracked `skills/` tree into `/home/air/.agents/skills` with `$UID:0` ownership. The daemon and agent run under the same non-root identity in the stock image. External skill installation and `AGENT_SKILLS_DIR` are agent-facing surfaces; that tree cannot authorize automatic daemon execution. The image already protects `/opt/air/skill-bunfig.toml` with root-owned `/opt` and `/opt/air` ancestors, and includes Python 3 on Debian.

## Goals / Non-Goals

Always compose the lint gate for the current covered operations. Use release-matched script and asset bytes protected by OS permissions, with one bounded execution pipeline and the current skill API envelope.

Leave the three shipped rule engines and their tables untouched. Do not change agent skill discovery, external installation, prompt guidance, ACP privacy classification, platform adapters, readiness, request gates, or the skill CLI. There is no enable switch, search path, per-check timeout, or new config key. Operators still own the trust of executables explicitly added as extras.

## Decisions

### 1. Protected package, fixed identity

Install these tracked sources from `skills/` at the same relative names under `/opt/air/outbound-lint/`. The first column also serves as the stable built-in diagnostic label and order.

| ID | Path relative to `skills/` or the protected root |
| --- | --- |
| `writing-style-guideline` | `writing-style-guideline/scripts/lint.sh` |
| `chinese-content-writing-guideline` | `chinese-content-writing-guideline/scripts/lint.sh` |
| `chinese-traditional-conversion` | `chinese-traditional-conversion/scripts/convert.py` |

Copy `char_map.json`, `ambiguous_chars.json`, `term_map.json`, and `naer_terms.json` explicitly into `chinese-traditional-conversion/assets/` under the same root. `convert.py` resolves its data relative to `__file__`; preserve the layout, including the optional upstream advisory file present in this release. Do not copy maintenance tooling or add a second discoverable skill tree. Keep the existing agent skill installation and source notices intact.

In `Containerfile`'s final stage add root-owned copies before the post-`COPY --link` directory step, with `0555` scripts, `0444` data and `0755` directories. Preserve the existing hardening of `/opt` and `/opt/air`. The immutable image path is the same under Helm and Compose. Neither `HOME`, cwd, `agent.skillsDir`, environment overrides, nor user configuration supplies a built-in executable or data path.

For native Linux, add `scripts/install-outbound-lint.sh` as an explicit root-only deployment command, following `scripts/install-skill-bunfig.sh` for invocation. From a deployer-controlled checkout of the matching release, install the same named files and modes at the fixed path, using a fixed `/usr/bin:/bin` in the installer. Provision `/opt` and `/opt/air` if absent; refuse unsafe existing ancestors before writing. Prepare in a fresh root-only sibling directory, publish only the complete tree, and replace the previous installation while the service is stopped. Incomplete preparation leaves the old tree in place. Restart after provisioning. A developer without host root can run the stock rootless container. Native deployment assumes distro-managed `/usr/bin` tools, including Bash, Python 3, GNU grep with `-P`, awk, and coreutils. Do not run the daemon or agent as UID 0.

Add `resolveBuiltinOutboundLintChecks` in `src/skills/outbound-lint.ts`. Resolve once during `AgentCore` composition. Walk `/`, `/opt`, `/opt/air`, and the named package components using `lstat`, checking parents before children. Require root ownership, directory or regular-file type as appropriate, no symlinks, and no group/other write bit. Reject UID 0 runtime and require readable script/data files and traversable directories for the non-root deployment. Operating-system executables and standard libraries are distro-managed prerequisites; do not resolve them through agent or operator PATH. A failed protected-package check records an unavailable built-in plan. It does not invalidate operator config or abort startup. Covered requests fail with the existing unavailable result before spawning anything. There is no fallback to the skill tree. Treat root deployment changes as administrative actions requiring a stopped service; unprivileged edits to the protected installation are outside the normal deployment contract. The checks protect the selected script and data path, not the host or application source from a privileged administrator.

### 2. Effective extras and composition

In `AgentCore`, always create and inject an `OutboundLint` instance, supplying `config.skills?.outboundLint?.checks ?? []` as extras. Keep YAML/env validation and Helm rendering unchanged. A present `[]`/`null` for YAML/env still errors. Helm's empty list emits no override, `env.AGENT_OUTBOUND_LINT_CHECKS` remains mutually exclusive with a non-empty chart list, and the existing reorder-sensitive checksum applies to the rendered raw override.

Reserve the three exact historical `/home/air/.agents/skills/<relative-path>` strings and the three exact protected `/opt/air/outbound-lint/<relative-path>` strings in the effective extras list. Filter every occurrence before constructing states, without modifying the loaded configuration. Preserve the order and multiplicity of other entries. Do not probe their filesystem identity, infer aliases from a matching basename or suffix, or change symlink semantics. Other spellings are explicit operator entries; operators who previously listed the same scripts from a custom or development path should remove those entries. No config migration or shim.

Use a single `createOutboundLint` factory taking an object with `builtIns` (ordered check descriptors, or `null` for unavailable), `extraChecks`, and `daemonCwd`. Explicit `builtIns: []` is only for runner tests and existing integration fixtures that exercise arbitrary executables; no production caller uses it. A descriptor has a diagnostic label, absolute command, an argument builder for the staged path and acknowledgement flag, and its fixed environment. Keep `OutboundLint.readSource` and `OutboundLint.run` signatures. All descriptors use `shell: false`, the daemon cwd captured at composition, and ignored stdin.

| Checker | Absolute command and argument vector |
| --- | --- |
| Style built-ins | `/usr/bin/bash`, `["<protected-script>", payloadPath]` |
| Conversion built-in | `/usr/bin/python3`, `["-I", "<protected-converter>", "--check", "--lint-report", ...acknowledgement, payloadPath]` |
| An extra ending in `/chinese-traditional-conversion/scripts/convert.py` | Its configured executable, `["--check", "--lint-report", ...acknowledgement, payloadPath]` |
| Other `.py` extras | Their configured executable, `["--check", payloadPath]` |
| All other extras | Their configured executable, `[payloadPath]` |

The acknowledgement list is `["--accept-review"]` only when the existing `run` flag is true. `ReplyHandler.handleSendReply` alone forwards this flag; edits and captions continue without it. Run Bash and Python explicitly to avoid interpreting `#!/usr/bin/env` against an ambient PATH. Give built-ins only `PATH=/usr/bin:/bin` for helper lookup and `TMPDIR` set to the runner's private request directory. The Bash scripts set `LC_ALL=C.UTF-8` themselves. Python `-I` removes cwd/script-directory and user site import lookup. Extras retain `env: {}`.

### 3. Staging, order, and deadline

Keep handler dispatch and the `readSource` path, type and size checks. Decode validated staged bytes with `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` in place of permissive decoding, preserving any UTF-8 BOM as before. Invalid UTF-8 returns `SKILL_OUTBOUND_PAYLOAD_INVALID` before launch. The Python converter reads strict UTF-8 and otherwise skips a malformed file with a possible zero exit. Delivery still uses the authoritative text read once and normalized by the handler. Both stages receive the validated real path, preserving the staged extension for Markdown protection. Retain the original file on rejection; no built-in writes to it. The checks still reopen an agent-owned path; concurrent changes to that path or its bytes after validation are outside this contract.

When the plan is available, create one `0700` request directory before process timing begins if built-ins are present or a text-only fallback is needed. Pass it as built-in `TMPDIR` so the shell scripts' `mktemp` output is confined to runner-owned scratch. For a text-only caller, use one `payload.md` at mode `0600` in that same directory for both stages. Delete the directory in `finally` after any outcome, including setup failure after directory creation, without removing the original staged file.

In `runChecks`, retain ordered result states and use one stage cursor. Start each built-in after the preceding check settles, including pipe drain or a launch or stream failure. After the third settles, start all extras before waiting on any. Continue past numeric rejection and settled execution failures while time remains, so a later unavailable still outranks an earlier rejection and both stages can contribute rejection details. Use a single timer and monotonic cutoff, 5,000 ms from immediately before the first launch, including child exit and drain across both stages. Check the cutoff before each launch and in close handling. An expired run launches no further check, kills unfinished launched work with `SIGKILL`, destroys its pipes and settles unavailable without awaiting `close`. Do not create per-stage timers. A zero-extra run settles after the last built-in.

On Linux spawn each built-in in its own process group (`detached: true`, without `unref`). On deadline or forced termination for a launch/stream failure, signal `-child.pid` for the built-in group when a PID exists. A Bash helper can still hold a pipe after the parent exits, so group termination must not depend on the parent's running state. Ignore a missing group and keep settlement independent of the kill result. Keep direct-child cancellation for extras. The built-in scratch is cleaned after cancellation in the same request `finally`.

### 4. Exit classification and diagnostics

Preserve exit-driven classification. Both Bash scripts print line-addressed findings to stdout and summaries to stderr. Exit 0 can include warnings; exit 1 indicates a rule error; the scripts also use exit 2 for usage or dependency errors. The shipped `convert.py` supports `--check --lint-report` on a file, emits `<path>:<line>:<column>: ERROR [<rule>] …` to stdout, and summarizes on stderr. It returns 2 for must-fix, 1 for protected or unacknowledged review, and 0 otherwise. Acknowledgement can downgrade review only. Deterministic conversions alone, settled findings and NAER advisories do not trigger failure; `--check` neither applies them nor supplies delivery text. Do not use its default in-place mode, `--stdin`, `--diff` or `--json`.

For either stage, preserve the numeric nonzero contract, including tool-owned usage codes, without inferring failure from stdout or stderr. Missing or untrusted package files, spawn failure, signals, runner-observable setup or pipe I/O failure, and deadline return `SKILL_OUTBOUND_LINT_UNAVAILABLE` with no data. An executable's internal I/O handling remains governed by its exit code; a runner-controlled staged-file validation or read failure instead returns `SKILL_OUTBOUND_PAYLOAD_INVALID`. Otherwise the first numeric failure in built-in order followed by effective extras order supplies `exitCode`. Reuse `buildDiagnostic` with the descriptor's label for built-ins and basename for extras. Retain recognized pathless findings and explicit fixes ahead of fallback output, ignore passing streams, and keep the current 768-byte serialized ceiling (including transport status and LF) and `truncated` field. Do not add checker bytes to daemon logs or audit output. No rejection or unavailability spends a successful delivery slot.

## Risks / Trade-offs

Sequential built-ins consume part of the existing five-second budget; they do not grant extensions to slower extras. Native deployments need one protected install matching the software release, even when no extras are configured. A local configuration can name executables outside the protected tree as extras; this remains an explicit operator decision and is never used as fallback.

## Operator documentation review

Human-review the `config.example.yaml` and `helm/values.yaml` examples, `docs/reference/config-schema.md` outbound lint section, `docs/admin/deployment-modes.md` native deployment procedure, and `docs/extending/contributing.md` local setup note. Check that they distinguish defaults from extras, explain exact redundant paths and trust for any other executables, and make the native install and restart actionable. Do not add copy snapshots or assertions about documentation wording.
