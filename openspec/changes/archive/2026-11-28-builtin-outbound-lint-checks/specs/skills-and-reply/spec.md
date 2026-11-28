# Skills and Reply Delta

## ADDED Requirements

### Requirement: Built-In Outbound Checker Trust

The daemon SHALL run outbound built-ins only from the protected release installation. It SHALL NOT discover or fall back to scripts or assets under an agent-writable skill root.

#### Scenario: An agent-facing copy does not override a built-in

- **GIVEN** the protected release installation is available and an agent-facing skill tree contains a different script or converter asset at the corresponding relative path
- **WHEN** a covered delivery reaches the lint gate
- **THEN** the daemon SHALL use only the protected copies for the built-ins
- **AND** the built-in commands and their helper lookup SHALL NOT inherit an agent or daemon `PATH`

#### Scenario: Missing or unsafe installation fails closed

- **GIVEN** the daemon starts with a protected script or converter asset missing, not a regular file, or reached through a writable or symlinked component
- **WHEN** a covered delivery reaches the lint gate
- **THEN** the result SHALL be `SKILL_OUTBOUND_LINT_UNAVAILABLE` with no diagnostics
- **AND** no checker SHALL start and no delivery SHALL occur
- **AND** startup and operations outside the lint gate SHALL NOT fail because of the missing or unsafe package

## MODIFIED Requirements

### Requirement: Covered Delivery Payload File

On Discord and Misskey, `send-reply`, `edit-reply`, and `send-file` captions SHALL use the staged payload file as their checked and delivered source. The server SHALL read it once and validate path containment, regular-file type, size, readability, and UTF-8 before checking. Text-only API calls SHALL use a private temporary payload for lint.

#### Scenario: Staged file is the single source

- **GIVEN** a covered invocation whose `messageFilePath` or `captionFilePath` names an existing file inside the session staging directory
- **WHEN** the handler reaches its delivery boundary
- **THEN** it SHALL require the staging directory itself to resolve inside the workspace `tmp/` root, then open the file once through that resolved path and validate regular-file type and the size cap on that descriptor
- **AND** it SHALL normalize the bytes read from that descriptor with `unescapeNewlines(stripXmlTags(...))`
- **AND** both checker stages SHALL receive that same absolute file path
- **AND** the platform adapter SHALL receive the normalized text from that buffer

#### Scenario: Invalid payload path is refused before any checker

- **WHEN** the supplied path is relative, outside the session staging directory, escapes it through a symlink, is not a regular file, is unreadable, exceeds the payload size cap, or names a draft with invalid UTF-8
- **THEN** the skill SHALL return `SKILL_OUTBOUND_PAYLOAD_INVALID` without running a checker or touching the platform
- **AND** the error SHALL instruct the agent to write the payload under the session staging directory and pass its absolute path

#### Scenario: The file is authoritative over the posted field

- **GIVEN** a covered invocation whose posted text differs from its staged file
- **WHEN** the handler resolves the source
- **THEN** it SHALL check and deliver the file's normalized text
- **AND** a blank authoritative reply or edit draft SHALL be rejected by the existing empty-message rule without running a checker

#### Scenario: Text-only API caller uses a private fallback file

- **GIVEN** a covered invocation with no payload path parameter and an available protected package
- **WHEN** the handler reaches the lint gate
- **THEN** the runner SHALL write the posted text to a private temporary `.md` file in a `0700` directory with `0600` permissions
- **AND** every launched checker SHALL receive that one path, including when no extras are configured
- **AND** the runner SHALL remove the directory after settlement

#### Scenario: Checked bytes and delivered bytes agree for plain text

- **GIVEN** an agent stages plain text with no XML-like tags and no literal `\n` escapes and leaves the file unchanged during the request
- **WHEN** the checkers read the staged file and the platform receives the normalized buffer
- **THEN** both SHALL be byte-identical

#### Scenario: Out-of-scope operations ignore payload paths

- **WHEN** the platform is Email or the operation is a reaction, another skill, or a captionless file batch
- **THEN** no payload path SHALL be validated or read for linting

### Requirement: Outbound Check Execution

For each covered lint run, the daemon SHALL settle the fixed built-ins sequentially before launching the concurrent extras stage. Both stages SHALL share one 5,000 ms process-and-drain deadline and use the captured daemon working directory, direct process launch, and ignored stdin.

#### Scenario: Built-ins run in fixed order without extras

- **GIVEN** no outbound lint extras are configured
- **WHEN** a covered delivery reaches the lint gate and the protected package is available
- **THEN** the daemon SHALL start the writing style, Chinese content writing, and Traditional Chinese conversion checks in that order, each after the preceding check settles

#### Scenario: All checks start together and report in configured order

- **GIVEN** extras are configured and the last built-in is still running or draining output
- **WHEN** the runner schedules checks before the deadline
- **THEN** no extra SHALL start until the last built-in settles
- **AND** all checks in the extras stage SHALL start together before any extra is awaited
- **AND** extras SHALL report in effective configuration order within each diagnostic priority
- **AND** a completed numeric rejection SHALL NOT skip a later check while time remains

#### Scenario: Argument convention is deterministic by extension

- **WHEN** the built-ins run
- **THEN** each style script SHALL receive only the staged path and the converter SHALL receive `--check --lint-report`, the staged path, and `--accept-review` only for an acknowledged `send-reply`
- **WHEN** extras run
- **THEN** a `.py` extra SHALL receive `--check` and the staged path, and other extras SHALL receive only that path
- **AND** an extra with the shipped converter suffix SHALL also receive `--lint-report` and the existing reply-only acknowledgement flag when applicable

#### Scenario: Isolated execution context

- **WHEN** either stage spawns a check
- **THEN** it SHALL use the daemon working directory captured at composition
- **AND** the built-ins SHALL receive only a fixed OS tool search path and a runner-created private scratch path in their supplied environment
- **AND** extras SHALL keep an empty supplied environment
- **AND** no stage SHALL use a shell command string or supply stdin
- **AND** no request, session, workspace, or agent value other than the staged path and supported review flag SHALL be added to argv
- **AND** the runner SHALL NOT forward agent or request environment values

#### Scenario: Deadline kills remaining checks

- **WHEN** the shared deadline expires with a check running or its output undrained, or before another check starts
- **THEN** the runner SHALL stop launching checks, send `SIGKILL` to unfinished extras and unfinished built-in process groups, destroy their pipes, and settle without waiting for `close`
- **AND** the result SHALL be `SKILL_OUTBOUND_LINT_UNAVAILABLE`
- **AND** the runner SHALL remove the built-in scratch directory even if a helper was still draining output at the deadline

#### Scenario: A spawn failure is not a pass

- **WHEN** a check cannot be spawned, exits by signal, or its streams fail
- **THEN** the result SHALL be `SKILL_OUTBOUND_LINT_UNAVAILABLE`
- **AND** another check exiting zero SHALL NOT turn the result into a pass

### Requirement: Outbound Check Result And Diagnostics

Delivery SHALL proceed only when all required checks exit zero. Numeric nonzero exits SHALL reject, with the first failure in built-in then extras order supplying the exit code. Launch failure, signal, runner setup or stream I/O failure, or deadline SHALL produce unavailable and take precedence. Checker output SHALL affect diagnostics only.

#### Scenario: Every check passes

- **WHEN** every check exits zero before the deadline with its output drained, even if a check prints an error
- **THEN** delivery SHALL proceed with the normalized text
- **AND** checker output SHALL NOT alter the delivered text

#### Scenario: Converter is read-only and keeps its acknowledgement scope

- **GIVEN** the staged Markdown raises only unsettled converter review findings and the other checks pass
- **WHEN** `send-reply` is called without and then with review acknowledgement on that draft
- **THEN** the first invocation SHALL reject and the second SHALL pass
- **AND** the converter SHALL NOT change the staged file on either invocation
- **AND** acknowledgement SHALL NOT waive protected or must-fix converter findings or any style-check failure

#### Scenario: Rejection carries ordered typed data

- **WHEN** at least one check exits nonzero and no check is unavailable, even if the failing check prints only advisory text or nothing
- **THEN** the failed result SHALL be `{ success: false, error, code: "SKILL_OUTBOUND_LINT_REJECTED", data: { exitCode, truncated, diagnostic? } }` in that field order
- **AND** the reporting order SHALL be built-ins first, then extras in effective configuration order within each diagnostic priority
- **AND** `diagnostic` SHALL be omitted if no rejecting checker supplies a retained line
- **AND** a check with no retained line SHALL contribute no labelled block

#### Scenario: A confirmation is never cleared by another failure

- **GIVEN** two distinct covered reply requests for one session whose executions overlap
- **WHEN** one delivers successfully and the other is rejected, in either settlement order
- **THEN** the session's delivery flag SHALL remain published
- **AND** the rejected request SHALL NOT publish a delivery flag, consume the reply-count gate, or change an anchor

#### Scenario: Diagnostics merge both streams within one budget

- **GIVEN** a passing checker emits verbose output, and a rejecting checker reports a blocking finding after warnings or context
- **WHEN** the diagnostic is built from stdout and stderr
- **THEN** it SHALL omit passing output and put a recognized blocking finding before lower-priority rejecting-checker output
- **AND** the finding SHALL include its checker label, rule, payload location, and any recognized explicit correction before lower-priority detail, without requiring space for the absolute payload path
- **AND** the two built-in style checkers SHALL have distinct labels
- **AND** byte-identical lines within a check SHALL be deduplicated
- **AND** the complete serialized result line, including the HTTP status suffix and newline when forwarded by the CLI, SHALL fit within 768 UTF-8 bytes without splitting a code point or JSON escape
- **AND** the truncation flag SHALL remain outside the diagnostic text and indicate clipping or omitted output from a rejecting checker

#### Scenario: Unstructured rejecting output remains available

- **GIVEN** a rejecting checker emits a nonempty line that does not match a recognized finding and no structured finding is available
- **WHEN** the diagnostic is built
- **THEN** it SHALL retain a bounded excerpt of the rejecting output

#### Scenario: Unavailable carries no diagnostics

- **WHEN** the result is `SKILL_OUTBOUND_LINT_UNAVAILABLE`, including when an earlier check rejected
- **THEN** the result SHALL omit `data` and any partial checker output
- **AND** its fixed error SHALL tell the agent to report the unavailable or misconfigured checker instead of rewriting the draft blindly

#### Scenario: Rejection leaves delivery state and gates intact

- **WHEN** a covered operation is rejected
- **THEN** no platform write, upload, edit, or delete SHALL occur
- **AND** `replySent`, `fileSent`, `lastSentMessageId`, delivery anchors, success counters, and one-success gates SHALL remain unchanged
- **AND** the existing per-session attempt limits and request deduplication SHALL remain authoritative

#### Scenario: Corrected draft can deliver in the same session

- **GIVEN** a rejection and an active turn within the existing attempt limits
- **WHEN** the agent revises the payload file so every check exits zero and reruns the skill
- **THEN** delivery SHALL proceed without the rejection having consumed a successful-delivery slot

### Requirement: Outbound Lint Configuration And Sources

The system SHALL interpret `skills.outboundLint.checks` as optional ordered extras. Helm and the environment SHALL override YAML for extras only. Missing extras SHALL leave all built-ins active. A present section SHALL be a mapping and a present list SHALL be a non-empty array of non-empty absolute strings without NUL.

#### Scenario: Omitted section disables the feature

- **WHEN** `skills.outboundLint` or its `checks` key is omitted and `AGENT_OUTBOUND_LINT_CHECKS` is unset or empty
- **THEN** startup SHALL succeed and the optional extras stage SHALL have no checks
- **AND** the three built-ins SHALL remain active for covered deliveries

#### Scenario: Valid operator configuration

- **GIVEN** YAML contains an ordered list of absolute custom checker paths
- **WHEN** the configuration is loaded
- **THEN** startup SHALL succeed and preserve the array order
- **AND** it SHALL NOT probe whether any extra exists, is executable, or has an interpreter

#### Scenario: Prior lists naming the stock built-ins run them only once

- **GIVEN** the effective list contains entries below, interleaved with other custom paths or repeated
  ```yaml
  - /home/air/.agents/skills/writing-style-guideline/scripts/lint.sh
  - /home/air/.agents/skills/chinese-content-writing-guideline/scripts/lint.sh
  - /home/air/.agents/skills/chinese-traditional-conversion/scripts/convert.py
  ```
- **WHEN** the outbound pipeline is composed
- **THEN** these exact entries and the corresponding exact paths under `/opt/air/outbound-lint` SHALL be omitted from the extras stage
- **AND** the relative order of all other entries SHALL be unchanged

#### Scenario: Invalid shapes fail at startup

- **WHEN** `skills.outboundLint` is not a mapping, or a present `checks` is `null`, an empty list, a non-array, or contains a non-string, empty, relative, or NUL-containing element
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** a malformed section SHALL name `skills.outboundLint`, a malformed list SHALL name `skills.outboundLint.checks`, and an element error SHALL add its index

### Requirement: Outbound Lint Chart Value

The Helm chart SHALL expose `outboundLintChecks` for extras. A non-empty list SHALL render `AGENT_OUTBOUND_LINT_CHECKS` in the chart Secret as its JSON serialization; an empty list SHALL contribute no override. Setting both the list and `env.AGENT_OUTBOUND_LINT_CHECKS` SHALL fail rendering. Rendering SHALL NOT check executable paths.

#### Scenario: Non-empty value renders the Secret key

- **GIVEN** `outboundLintChecks` lists absolute extra checker paths
- **WHEN** the chart is rendered
- **THEN** the chart Secret SHALL contain `AGENT_OUTBOUND_LINT_CHECKS` equal to their JSON array
- **AND** the rendered value SHALL override the YAML extras without replacing the built-ins

#### Scenario: Empty value renders no override

- **GIVEN** `outboundLintChecks` is empty or unset and `env.AGENT_OUTBOUND_LINT_CHECKS` is unset
- **WHEN** the chart is rendered
- **THEN** the chart Secret SHALL NOT contain `AGENT_OUTBOUND_LINT_CHECKS`
- **AND** a mounted YAML `skills.outboundLint.checks` list SHALL remain effective for extras

#### Scenario: Two chart channels are rejected

- **GIVEN** both `outboundLintChecks` and `env.AGENT_OUTBOUND_LINT_CHECKS` are set
- **WHEN** the chart is rendered
- **THEN** rendering SHALL fail with a message naming both as mutually exclusive
