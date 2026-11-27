# Spec Delta

## ADDED Requirements

### Requirement: Outbound Lint Configuration

The system SHALL read an optional `skills.outboundLint.checks` ordered array of absolute checker paths; omission disables linting. A present `outboundLint` MUST be a mapping and a present `checks` MUST be a non-empty array of non-empty absolute strings without NUL, else startup fails with `CONFIG_INVALID`.

#### Scenario: Omitted section disables the feature

- **WHEN** `skills.outboundLint` or its `checks` key is omitted
- **THEN** startup SHALL succeed and no outbound checker SHALL run for any skill

#### Scenario: Valid operator configuration

- **GIVEN** the YAML below under `skills:`
  ```yaml
  outboundLint:
    checks:
      - /home/air/.agents/skills/writing-style-guideline/scripts/lint.sh
      - /home/air/.agents/skills/chinese-content-writing-guideline/scripts/lint.sh
      - /home/air/.agents/skills/chinese-traditional-conversion/scripts/convert.py
  ```
- **WHEN** the configuration is loaded
- **THEN** startup SHALL succeed and preserve the array order
- **AND** it SHALL NOT probe whether any path exists, is executable, or has an interpreter

#### Scenario: Invalid shapes fail at startup

- **WHEN** `skills.outboundLint` is not a mapping, or a present `checks` is `null`, an empty list, a non-array, or contains a non-string, empty, relative, or NUL-containing element
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** a malformed section SHALL name `skills.outboundLint`, a malformed list SHALL name `skills.outboundLint.checks`, and an element error SHALL add its index

#### Scenario: YAML is the only configuration surface

- **WHEN** no `skills.outboundLint.checks` key is present in YAML
- **THEN** no environment variable or Helm value SHALL enable the feature

### Requirement: Covered Delivery Payload File

On Discord and Misskey, `send-reply`, `edit-reply`, and `send-file` SHALL use the agent-supplied payload file as the checked and delivered source. The server MUST validate it as an absolute, readable regular file within `{workspace}/tmp/{sessionId}` (symlink-aware) under the payload size cap before any checker runs, and read it once.

#### Scenario: Staged file is the single source

- **GIVEN** a covered invocation whose `messageFilePath` or `captionFilePath` names an existing file inside the session staging directory
- **WHEN** the handler reaches its delivery boundary
- **THEN** it SHALL require the staging directory itself to resolve inside the workspace `tmp/` root, then open the file once through that resolved path and validate regular-file type and the size cap on that descriptor
- **AND** it SHALL normalize the bytes read from that descriptor with `unescapeNewlines(stripXmlTags(...))`
- **AND** the checkers SHALL receive that same absolute file path
- **AND** the platform adapter SHALL receive the normalized text from that buffer

#### Scenario: Invalid payload path is refused before any checker

- **WHEN** the supplied path is relative, outside the session staging directory, escapes it through a symlink, is not a regular file, is unreadable, or exceeds the payload size cap
- **THEN** the skill SHALL return `SKILL_OUTBOUND_PAYLOAD_INVALID` without running a checker or touching the platform
- **AND** the error SHALL instruct the agent to write the payload under the session staging directory and pass its absolute path

#### Scenario: The file is authoritative over the posted field

- **GIVEN** a covered invocation whose posted text differs from its staged file
- **WHEN** the handler resolves the source
- **THEN** it SHALL check and deliver the file's normalized text
- **AND** a blank authoritative reply or edit draft SHALL be rejected by the existing empty-message rule, not by a checker

#### Scenario: Text-only API caller uses a private fallback file

- **GIVEN** a covered invocation with no payload path parameter
- **WHEN** linting is enabled
- **THEN** the runner SHALL write the posted text to a private temporary `.md` file in a `0700` directory with `0600` permissions, check that file, and delete the directory in `finally`

#### Scenario: Checked bytes and delivered bytes agree for plain text

- **GIVEN** an agent stages plain text with no XML-like tags and no literal `\n` escapes
- **WHEN** the checkers read the staged file and the platform receives the normalized buffer
- **THEN** both SHALL be byte-identical
- **AND** a test SHALL pin that consequence, without asserting documentation wording

#### Scenario: Out-of-scope operations ignore payload paths

- **WHEN** the platform is Email or the operation is a reaction, another skill, or a captionless file batch
- **THEN** no payload path SHALL be validated or read for linting

### Requirement: Skill Script Payload Path Handoff

The three covered skill scripts SHALL post the resolved payload path as `messageFilePath` or `captionFilePath` alongside the existing text field, and SHALL delete the payload file only after a successful skill response, so a rejected draft remains editable in place.

#### Scenario: Scripts post the resolved real path

- **WHEN** `send-reply`, `edit-reply`, or a captioned `send-file` reads its payload file
- **THEN** it SHALL post the resolved real path in its new path parameter and keep the existing text parameter
- **AND** the new parameter SHALL be omitted when the optional caption file was not supplied

#### Scenario: Shared-mode identity is snapshotted before payload I/O

- **GIVEN** shared-process mode with a current-session pointer and JWT
- **WHEN** a covered script resolves its identity and then reads the payload
- **THEN** the owning session and JWT SHALL be resolved once, before the asynchronous read
- **AND** a pointer that moved by the time the payload is read SHALL fail with `SKILL_SESSION_UNRESOLVED` before any file is touched
- **AND** the API call SHALL carry the identity resolved at script start

#### Scenario: Rejection retains the payload for revision

- **WHEN** the skill response reports failure
- **THEN** the script SHALL leave the payload file in place
- **AND** the agent SHALL be able to edit that same file and rerun the same skill

#### Scenario: Success consumes the payload

- **WHEN** the skill response reports success
- **THEN** the script SHALL best-effort delete the payload file

#### Scenario: Other skills keep their existing consumption

- **WHEN** a skill outside the three covered skills reads a payload file
- **THEN** its existing read-and-delete behavior SHALL be unchanged

### Requirement: Outbound Check Execution

Each configured check SHALL run concurrently without a shell, with an empty environment, the daemon working directory captured once, and one 5,000 ms deadline covering process and drain. `.py` checks receive `--check <payloadPath>`; every other check receives `<payloadPath>`; no check receives stdin.

#### Scenario: Argument convention is deterministic by extension

- **WHEN** a check path ends in `.py`
- **THEN** it SHALL be spawned with exactly `["--check", payloadPath]`
- **WHEN** a check path ends in `.sh`, `.bash`, or any other extension
- **THEN** it SHALL be spawned with exactly `[payloadPath]`

#### Scenario: Isolated execution context

- **WHEN** checks are spawned
- **THEN** they SHALL use `shell: false`, `env: {}`, stdin ignored, and the daemon working directory captured once at composition
- **AND** no request, session, workspace, or agent value SHALL reach the environment or argument vector

#### Scenario: All checks start together and report in configured order

- **GIVEN** three configured checks
- **WHEN** a payload is checked
- **THEN** all three SHALL be started before any is awaited
- **AND** a rejection SHALL report the exit code of the first failing check in configured order

#### Scenario: Deadline kills remaining checks

- **WHEN** the 5,000 ms deadline expires with a check still running or its output not drained
- **THEN** the runner SHALL send `SIGKILL` to each still-running check, destroy the pipes, and settle without waiting for `close`
- **AND** the result SHALL be `SKILL_OUTBOUND_LINT_UNAVAILABLE`

#### Scenario: A spawn failure is not a pass

- **WHEN** a configured check cannot be spawned, exits by signal, or its streams fail
- **THEN** the result SHALL be `SKILL_OUTBOUND_LINT_UNAVAILABLE`
- **AND** another check exiting zero SHALL NOT turn the result into a pass

### Requirement: Outbound Check Result And Diagnostics

Delivery SHALL proceed only when every configured check exits 0. Any nonzero exit SHALL return `SKILL_OUTBOUND_LINT_REJECTED`; launch failure, signal, fatal I/O, or deadline SHALL return `SKILL_OUTBOUND_LINT_UNAVAILABLE`, which is never a pass. Diagnostics are bounded and never appear in the agent-facing error.

#### Scenario: Every check passes

- **WHEN** every check exits 0 before the deadline with its output drained
- **THEN** delivery SHALL proceed with the normalized text
- **AND** checker output SHALL NOT alter the delivered text

#### Scenario: Rejection carries ordered typed data

- **WHEN** at least one check exits nonzero and no check is unavailable
- **THEN** the failed result SHALL be `{ success: false, error, code: "SKILL_OUTBOUND_LINT_REJECTED", data: { exitCode, truncated, diagnostic? } }` in that field order
- **AND** `exitCode` SHALL be the first failing check in configured order
- **AND** `diagnostic` SHALL be omitted when no stream emitted bytes
- **AND** a check that emitted no retained line SHALL contribute no labelled block

#### Scenario: A confirmation is never cleared by another failure

- **GIVEN** two distinct covered reply requests for one session whose executions overlap
- **WHEN** one delivers successfully and the other is rejected, in either settlement order
- **THEN** the session's delivery flag SHALL remain published
- **AND** the rejected request SHALL NOT publish a delivery flag, consume the reply-count gate, or change an anchor

#### Scenario: Diagnostics merge both streams within one budget

- **WHEN** checks emit output on stdout and stderr
- **THEN** the diagnostic SHALL merge both streams per check, label each block with the configured path, and drop byte-identical lines
- **AND** the combined diagnostic SHALL NOT exceed 4,096 UTF-8 bytes, clipping at a character boundary
- **AND** the truncation flag SHALL be outside the diagnostic text

#### Scenario: Unavailable carries no diagnostics

- **WHEN** the result is `SKILL_OUTBOUND_LINT_UNAVAILABLE`
- **THEN** the result SHALL omit `data` and any partial checker output
- **AND** its fixed error SHALL tell the agent to report the unavailable or misconfigured checker instead of rewriting the draft blindly

#### Scenario: Rejection leaves delivery state and gates intact

- **WHEN** a covered operation is rejected
- **THEN** no platform write, upload, edit, or delete SHALL occur
- **AND** `replySent`, `fileSent`, `lastSentMessageId`, delivery anchors, success counters, and one-success gates SHALL remain unchanged
- **AND** the existing per-session attempt limits and request deduplication SHALL remain authoritative

#### Scenario: Corrected draft can deliver in the same session

- **GIVEN** a rejection and an active turn within the existing attempt limits
- **WHEN** the agent revises the payload file so every check exits 0 and reruns the skill
- **THEN** delivery SHALL proceed without the rejection having consumed a successful-delivery slot

### Requirement: Outbound Lint Diagnostic Privacy And Recovery

Failed ACP tool updates carrying a canonical lint result line SHALL be logged at ERROR with only tool id, status, classification, and stable code; daemon logs and audit entries SHALL NOT contain diagnostic bytes. Agent-facing errors SHALL be fixed per outcome.

#### Scenario: Failed tool update is projected to metadata only

- **GIVEN** a failed `tool_call_update` whose OMP `rawOutput.content[].text`, OpenCode `rawOutput.error`/`output`/`metadata.output`, or ACP `content[].content.text` contains a canonical lint result line
- **WHEN** `ChatbotClient.sessionUpdate` logs it
- **THEN** the entry SHALL have ERROR severity and only the tool id, status, classification, and lint code
- **AND** it SHALL NOT include the raw output, error, exit code fields, checker text, or serialized full update
- **AND** a complete canonical line SHALL match the serialized `success`, fixed error value, stable code, optional `data` shape, and, when present, the transport `statusCode` suffix

#### Scenario: Clipped canonical line is still recognized

- **GIVEN** a runtime envelope that clips the JSON line inside `data.diagnostic`
- **WHEN** the line begins with the canonical `success`, fixed `error`, `code`, and `data.exitCode`/`data.truncated`/`data.diagnostic` prefix in serialized field order
- **THEN** the update SHALL be classified as a lint failure
- **AND** an ordinary shell error that merely mentions a lint code, a mismatched error value, or trailing text SHALL keep its existing failure details

#### Scenario: Diagnostics stay out of daemon sinks

- **WHEN** a rejection returns diagnostics to the owning session
- **THEN** the authenticated HTTP response SHALL contain them
- **AND** daemon logs and `SessionAuditWriter` output SHALL NOT contain them

#### Scenario: Agent-facing error is fixed and actionable

- **WHEN** lint fails
- **THEN** the agent-facing `error` SHALL equal that outcome's exported fixed string
- **AND** it SHALL NOT contain any diagnostic sentinel or checker text
- **AND** the rejected and unavailable outcomes SHALL use distinct fixed errors
