# Spec Delta

## ADDED Requirements

### Requirement: Reaction CLI Help Is Local

`react-message --help` SHALL print usage and exit successfully without resolving session identity or contacting the Skill API. A reaction operation SHALL still require an authenticated session.

#### Scenario: Help works outside a session

- **GIVEN** the script has no session identity or session pointer and the Skill API is unreachable
- **WHEN** it is invoked with `--help` alone
- **THEN** it SHALL exit zero and print usage describing the reaction arguments
- **AND** it SHALL NOT attempt an API call

#### Scenario: Operational reaction still requires authentication

- **WHEN** a reaction request presents a live session ID without authentication for that session
- **THEN** the Skill API SHALL reject it before any platform write

## MODIFIED Requirements

### Requirement: Outbound Check Result And Diagnostics

Delivery SHALL proceed only when every configured check exits 0. Any numeric nonzero exit SHALL return `SKILL_OUTBOUND_LINT_REJECTED`. Launch failure, signal, fatal I/O, or deadline SHALL return `SKILL_OUTBOUND_LINT_UNAVAILABLE`, taking precedence over rejection. Checker output SHALL affect diagnostics only; the typed rejection SHALL prioritize recognized blocking findings within its budget.

#### Scenario: Every check passes

- **WHEN** every configured check exits 0 before the deadline with its output drained, even if a check prints an error
- **THEN** delivery SHALL proceed with the normalized text
- **AND** checker output SHALL NOT alter the delivered text

#### Scenario: Rejection carries ordered typed data

- **WHEN** at least one check exits nonzero and no check is unavailable, even if the failing check prints only advisory text or nothing
- **THEN** the failed result SHALL be `{ success: false, error, code: "SKILL_OUTBOUND_LINT_REJECTED", data: { exitCode, truncated, diagnostic? } }` in that field order
- **AND** `exitCode` SHALL be the exit code of the first rejecting check in configured order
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
- **AND** byte-identical lines within a check SHALL be deduplicated
- **AND** the complete serialized result line, including the HTTP status suffix when forwarded by the CLI, SHALL fit within 1,024 UTF-8 bytes without splitting a code point or JSON escape
- **AND** the truncation flag SHALL remain outside the diagnostic text and indicate clipping or omitted output from a rejecting checker

#### Scenario: Unstructured rejecting output remains available

- **GIVEN** a rejecting checker emits a nonempty line that does not match a recognized finding and no structured finding is available
- **WHEN** the diagnostic is built
- **THEN** it SHALL retain a bounded excerpt of the rejecting output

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
- **WHEN** the ACP client logs it
- **THEN** the entry SHALL have ERROR severity and only the tool id, status, classification, and lint code
- **AND** it SHALL NOT include the raw output, error, exit code fields, checker text, or serialized full update
- **AND** a complete canonical line SHALL match the serialized `success`, fixed error value, stable code, optional `data` shape, and, when present, the transport `statusCode` suffix

#### Scenario: Clipped canonical line is still recognized

- **GIVEN** a runtime envelope that clips the JSON line inside `data.diagnostic`
- **WHEN** the line begins with the canonical `success`, fixed `error`, `code`, and `data.exitCode`/`data.truncated`/`data.diagnostic` prefix in serialized field order
- **THEN** the update SHALL be classified as a lint failure
- **AND** an ordinary shell error that merely mentions a lint code, a mismatched error value, or trailing text SHALL keep its existing failure details

#### Scenario: Blocking diagnostic survives the OMP execute envelope

- **GIVEN** a skill CLI returns an outbound rejection with over-budget checker output and a compact blocking finding
- **WHEN** the pinned OMP runtime wraps the failed command in its execute result
- **THEN** the model's next request SHALL contain the lint code and that finding without fetching an artifact
- **AND** the corresponding failed ACP update SHALL still be classified as an outbound lint failure

#### Scenario: Diagnostics stay out of daemon sinks

- **WHEN** a rejection returns diagnostics to the owning session
- **THEN** the authenticated HTTP response SHALL contain them
- **AND** daemon logs and `SessionAuditWriter` output SHALL NOT contain them

#### Scenario: Agent-facing error is fixed and actionable

- **WHEN** lint fails
- **THEN** the agent-facing `error` SHALL equal that outcome's exported fixed string
- **AND** it SHALL NOT contain any diagnostic sentinel or checker text
- **AND** the rejected and unavailable outcomes SHALL use distinct fixed errors

### Requirement: Shell-Based Skill Execution

Skills SHALL be TypeScript scripts run by Bun in `skills/{skill-name}/scripts/`, with usage described in `SKILL.md`. Session-bound operations SHALL use the shared client at `skills/lib/client.ts` for HTTP calls and accept the `--session-id` parameter.

#### Scenario: Agent executes a skill script

- **GIVEN** an ACP Agent decides to use the `memory-save` skill
- **WHEN** the agent executes the script
- **THEN** the script SHALL receive `--session-id` as a parameter
- **AND** the script SHALL call the Skill API HTTP endpoint to perform the operation

#### Scenario: Skill receives session ID from environment variable (per-spawn mode)

- **GIVEN** a legacy per-spawn skill caller using environment-backed session identity
- **WHEN** it invokes the script with `--session-id "$SESSION_ID"`
- **THEN** existing per-spawn environment resolution SHALL remain compatible
- **AND** current bundled recipes SHALL instead pass the literal session id rendered in the prompt
- **AND** shared-process identity SHALL remain resolved by the authoritative current-session pointer, not a process-frozen environment value

#### Scenario: Shared-mode process environment carries no session identity variable

- **GIVEN** a shared-process (pool) agent process is spawned while serving session `sess_A`
- **WHEN** session `sess_B` later runs on the same process and the agent inspects its shell environment
- **THEN** `SESSION_ID` SHALL be absent from the environment
- **AND** a session-bound skill invocation SHALL resolve the owning session `sess_B` from the current-session pointer without agent involvement

#### Scenario: Unresolvable shared-mode identity fails loud

- **GIVEN** shared-process mode and a current-session pointer that is absent (lease ended)
- **WHEN** a skill script resolves the owning session
- **THEN** the library SHALL exit non-zero with a `SKILL_SESSION_UNRESOLVED` structured error naming the expected pointer path and the "invoke skills during a live turn" remedy
- **AND** the Skill API SHALL NOT be called

#### Scenario: Owning session resolved without agent work (shared mode)

- **GIVEN** a shared channel process running sessions for a channel
- **WHEN** a skill script invokes the shared client library for a session-bound operation
- **THEN** the library SHALL resolve the owning session id from the current-session pointer file (written only while that session holds the execution lease) and present that session's JWT
- **AND** the agent SHALL NOT need to read files or pass extra CLI arguments
- **AND** the script SHALL snapshot the session id and JWT at script start, so a backgrounded subprocess cannot observe a later session's pointer or JWT file

#### Scenario: Legacy free-text flag rejected

- **GIVEN** a skill script that sends or stores user-facing content (e.g. `send-reply`)
- **WHEN** the script is invoked with a legacy free-text flag such as `--message "定價 $0.435"` or `--message=定價 $0.435`
- **THEN** the script SHALL exit with a non-zero status and an error instructing the use of the payload-file flag (e.g. `--message-file`)
- **AND** the script SHALL NOT call the Skill API

#### Scenario: Free-text content stays off the command line

- **GIVEN** a skill script that carries free-text content (reply text, memory content, search queries, captions, reminder text)
- **WHEN** the script is invoked
- **THEN** the script SHALL NOT accept any free-text argument as a CLI value in any form
- **AND** any free-text argument SHALL be passed via a payload-file flag (e.g. `--message-file`, `--content-file`, `--query-file`, `--caption-file`) whose content is read from a file staged in the session-scoped TMPDIR, so no user-facing content ever appears on a shell command line

#### Scenario: Legacy free-text flags rejected in both forms

- **GIVEN** a skill script invoked with a legacy free-text flag (`--message`, `--content`, `--query`, or `--caption`)
- **WHEN** the flag is given in either form (`--flag value` or `--flag=value`)
- **THEN** the script SHALL exit non-zero with a clear error and SHALL NOT call the Skill API

#### Scenario: Owning session identity resolved without extra agent work

- **GIVEN** a skill script executed by the agent
- **WHEN** the shared client library resolves the owning session id
- **THEN** in per-spawn mode it SHALL resolve from the `SESSION_ID` environment variable, and in shared-process mode from the orchestrator-maintained current-session pointer file (written ONLY while the session holds the global execution lease via an atomic temp-file+rename write, and cleared on release)
- **AND** the library SHALL present the owning session's JWT, so in neither mode SHALL the agent need to read files or pass extra parameters

#### Scenario: Shared-mode pointer is the sole identity source

- **GIVEN** shared-process mode where the agent process environment SHALL NOT contain `SESSION_ID` (a spawn-time frozen value would name a different session)
- **WHEN** a skill script resolves its owning session
- **THEN** the pointer SHALL be the sole identity source and the library SHALL NOT fall back to any environment value
- **AND** when the pointer is unreadable or malformed (`sessionId` must be a non-empty string), the library SHALL fail with a stable `SKILL_SESSION_UNRESOLVED` structured error carrying the code in a machine-readable `code` field

#### Scenario: Session ID is advisory in shared-process mode

- **GIVEN** shared-process mode
- **WHEN** a skill script is invoked with an arbitrary `--session-id` value for a session-bound operation
- **THEN** the library SHALL substitute the pointer-resolved owning session in the API request body so the server's JWT `sub` check stays authoritative

#### Scenario: Skill snapshots identity at start

- **GIVEN** a skill script that performs a session-bound operation and may outlive the current turn
- **WHEN** the script starts
- **THEN** it SHALL snapshot the owning session id and the JWT file content ONCE at script start, so a backgrounded or late-running skill subprocess cannot observe a later session's pointer or JWT file

#### Scenario: Skill scripts run with scoped Bun permissions

- **GIVEN** a skill script is executed directly
- **WHEN** it is run
- **THEN** it SHALL use the shebang `#!/usr/bin/env -S bun run --no-env-file --no-install --config=/opt/air/skill-bunfig.toml`
- **AND** it SHALL load no `.env` file, install no package and read no `bunfig.toml` from its working directory, and SHALL stop with a non-zero exit when `/opt/air/skill-bunfig.toml` is missing

#### Scenario: SKILL.md describes the session-id source truthfully

- **GIVEN** a skill's `SKILL.md`
- **WHEN** it documents the session-id source
- **THEN** it SHALL state that the session id rendered in the system prompt is authoritative, and that `$SESSION_ID` is present only in per-spawn deployments

### Requirement: Skill Argument Parsing Matches The Previous Parser

Each built-in skill script SHALL parse existing operational flags to the same values the previous parser produced, including aliases, defaults, repeated flags and numeric flags.

#### Scenario: Alias and default

- **GIVEN** the memory-search script invoked with `-s abc --query-file q.txt`
- **WHEN** its arguments are parsed
- **THEN** the session id SHALL be `abc` and the limit SHALL be the number `10`

#### Scenario: Numeric flag

- **GIVEN** the memory-search script invoked with `--limit 5`
- **WHEN** its arguments are parsed
- **THEN** the limit SHALL be the number `5`

#### Scenario: Missing required flag

- **GIVEN** a skill script performing a session-bound operation without `--session-id` and without a session pointer
- **WHEN** it runs
- **THEN** it SHALL exit non-zero before any HTTP request, as before

### Requirement: Reaction Handling

The `react-message` skill SHALL add an emoji reaction to the message that triggered the session (`context.triggerMessageId`), and SHALL NEVER target a message the bot itself sent.

#### Scenario: Reaction added to trigger message

- **GIVEN** a session triggered by a message
- **WHEN** `react-message` is called with `emoji = "👍"`
- **THEN** the system SHALL call `platformAdapter.addReaction()` on the trigger message

#### Scenario: Reaction after a file send still targets the trigger message

- **GIVEN** a session that delivered files via `send-file` and has a trigger message `trigger-1`
- **WHEN** `react-message` is called with `emoji = "👍"`
- **THEN** the reaction SHALL be added to `trigger-1`
- **AND** the reaction SHALL NOT be added to the bot's own file message

#### Scenario: No trigger message for reaction

- **GIVEN** a session without a `triggerMessageId` (e.g., spontaneous post)
- **WHEN** `react-message` is called
- **THEN** the handler SHALL return an error indicating no trigger message exists

#### Scenario: Downgraded reaction reported truthfully

- **GIVEN** a Misskey note reaction whose adapter result is `success: true` with `storedReaction` different from the requested emoji
- **WHEN** the `react-message` handler builds its skill result
- **THEN** the result data SHALL report the stored reaction and indicate the requested emoji was not applied as such
- **AND** the reaction SHALL be recorded as sent and count as a response under the same rules as an unchanged reaction

#### Scenario: Reaction requires a valid emoji and trigger message

- **GIVEN** a `react-message` invocation
- **WHEN** the handler validates it
- **THEN** it SHALL require a non-empty `emoji` parameter and a valid `context.triggerMessageId` (the trigger message)
- **AND** it SHALL NOT act when the emoji is empty or the trigger message is absent

#### Scenario: Duplicate reactions prevented per channel

- **GIVEN** a workspace:channel combination
- **WHEN** `react-message` is called
- **THEN** the system SHALL track reactions per workspace:channel combination via `reactionSentMap` to prevent duplicate reactions

#### Scenario: Reaction after a file send stays on the trigger

- **GIVEN** a session that has since sent its own messages (e.g. a file message)
- **WHEN** `react-message` is called
- **THEN** the reaction SHALL be added to `context.triggerMessageId`
- **AND** it SHALL NEVER target a message the bot itself sent

### Requirement: Consumer Skill Handoff Regression Suite

The combined skill-handoff suite SHALL drive real orchestration, Skill API, session registry and reply/file/reaction handlers with the shared mock ACP fixture and mock platform. Both spawn shapes SHALL preserve authored native skill discovery, shared root/script inventory and current-session JWT/staging isolation.

#### Scenario: Both spawn shapes

- **WHEN** per-spawn and pooled OMP stage a payload and invoke a delivered absolute skill script path
- **THEN** the current session SHALL deliver its expected reply/file/reaction through the real handler chain with its own JWT and staging location.

#### Scenario: Isolation and retry

- **WHEN** a sibling JWT/staging path is presented or a session finishes without a response
- **THEN** the existing shared denial/retry rules SHALL remain and no sibling delivery or duplicate response SHALL occur.

#### Scenario: OpenCode consumer path

- **WHEN** OpenCode performs the same existing skill handoff
- **THEN** its current discovery, callback, script-entry and delivery outcomes SHALL remain unchanged.

#### Scenario: File and reaction responses retain summary behavior

- **WHEN** a turn delivers a file-only or reaction-only response
- **THEN** neither SHALL become a text-reply summary trigger
- **AND** retry SHALL remain suppressed for a file response or a reaction without eligible text lint recovery evidence

#### Scenario: Literal instructions and one retry

- **WHEN** a turn has no recorded response in either spawn shape
- **THEN** the existing retry SHALL run once with the active literal session ID, script root and staging path; a second missing response SHALL follow the current failure path.

#### Scenario: Consumer coverage stays cross-component

- **WHEN** the combined suite asserts a delivery, rejection or retry
- **THEN** it SHALL exercise the real orchestration and Skill API/handler chain rather than duplicate a single-component wiring or schema assertion.

### Requirement: Recorded-Response And Durable-Submission Retry Suppression

A recorded reply, reaction, or file delivery SHALL suppress missing-response retry, subject to the documented pre-delivery lint exception for a reaction alone. Durable email submission or uncertainty SHALL suppress a new mail submission and quota rollback.

#### Scenario: Session with a recorded response is not retried

- **GIVEN** the turn has a confirmed reply or file delivery, or only a reaction without eligible text lint recovery evidence
- **WHEN** the missing-response check runs
- **THEN** the retry mechanism SHALL NOT trigger

#### Scenario: Partial file delivery suppresses retry regardless of the API success flag

- **GIVEN** a `send-file` invocation that delivered some files before a mid-batch failure and reported the call as unsuccessful
- **WHEN** the missing-response check runs
- **THEN** the partial file delivery SHALL count as a produced file response
- **AND** the retry mechanism SHALL NOT trigger

#### Scenario: Durable email submission or uncertainty suppresses a new mail submission

- **GIVEN** any email path with a submitted or unknown durable operation for the current logical work
- **WHEN** the generic missing-response predicate and quota rollback are evaluated
- **THEN** they SHALL NOT authorize a new mail submission
- **AND** submitted third-party mail SHALL satisfy response accounting without writing normal reply anchors
- **AND** unknown SHALL return review-required without claiming successful delivery

### Requirement: Retry on Missing Reply

The system SHALL use the existing bounded same-session retry after an eligible `end_turn` when no supported response was recorded. A Discord or Misskey message turn with only its own confirmed reaction SHALL also be eligible when its trusted pre-delivery `send-reply` lint rejection of a staged file is unresolved and safe to correct.

#### Scenario: Successful retry produces reply

- **GIVEN** an agent completes without sending a reply, reaction, or file
- **WHEN** the retry mechanism triggers
- **THEN** the system SHALL send a retry prompt on the same session after clearing only safe pre-submission reply state
- **AND** if the agent successfully calls `send-reply` during retry, the session SHALL succeed

#### Scenario: Failed retry returns error

- **GIVEN** an agent completes without a recorded reply, reaction, or file response
- **WHEN** the retry prompt also completes without a recorded reply, reaction or file response, including partial file delivery regardless of the API success flag
- **THEN** the system SHALL return a failure response indicating the agent did not produce a recorded response

#### Scenario: Reaction alone does not resolve a lint-rejected intended reply

- **GIVEN** a live Discord or Misskey message session recorded its own successful reaction and an authenticated `send-reply` lint rejection of a validated staged file before the platform was reached
- **WHEN** the agent ends the turn cleanly with no recorded reply or file delivery, no competing side effect in flight, no text dispatch begun, and the retry budget still available
- **THEN** the same ACP session SHALL receive one corrective prompt if those conditions still hold at dispatch
- **AND** a corrected reply delivered before or during that corrective turn SHALL prevent any further corrective send
- **AND** if the retry ends without the text or another suppressing delivery, the outcome SHALL remain unsuccessful while retaining the actual reaction flag

#### Scenario: Recovery does not authorize a duplicate or cross-session send

- **GIVEN** a reaction and an apparent text failure
- **WHEN** evidence came only from tool output, a different session, another skill, a text-only submission, or an unavailable checker
- **THEN** it SHALL NOT trigger the lint-rejection exception
- **AND** a text dispatch already started, an unsettled side effect, an interrupted turn, or an active crash-recovery fence SHALL NOT authorize the exceptional retry
- **AND** competing text requests during the exceptional corrective turn SHALL admit at most one new platform text dispatch

#### Scenario: Crash-fenced completion cannot authorize either retry

- **GIVEN** a Discord or Misskey message session is fenced by crash handling
- **WHEN** crash handling returns a synthetic `end_turn`, even if the owning session has no confirmed receipt
- **THEN** neither the ordinary nor the lint-specific corrective turn SHALL run

#### Scenario: Confirmed receipts do not wait for advisory audit

- **GIVEN** a chat reply, reaction, or full or partial file send has confirmed delivery
- **WHEN** the turn checks that delivery while the skill-call audit is still pending
- **THEN** the owning session's corresponding receipt SHALL already reflect the delivery

#### Scenario: Neighboring turns cannot supply a delivery receipt

- **GIVEN** two active message sessions share a platform channel and only one has a trusted text lint rejection
- **WHEN** the host decides if the rejecting session has responded or is eligible for lint recovery
- **THEN** it SHALL use that session's confirmed reply, file, and reaction receipts and ignore the other session's deliveries

#### Scenario: Failed corrective turn retains confirmed side effects

- **GIVEN** a lint-rejection correction has been armed and a reaction was confirmed
- **WHEN** the correction fails, is cancelled, or throws after an ambiguous text dispatch with no confirmed text or file response
- **THEN** it SHALL return an unsuccessful outcome with the recorded reaction flag, and SHALL NOT send a fallback or authorize another corrective turn

#### Scenario: A reaction cannot resolve a lint rejection after the ordinary retry

- **GIVEN** an ordinary missing-response retry has consumed the existing retry budget
- **WHEN** it ends with only a reaction and otherwise eligible text lint rejection
- **THEN** it SHALL return an unsuccessful outcome with the recorded reaction flag, without a fallback or another prompt

#### Scenario: Retry prompt explains the cause and the correct pattern

- **GIVEN** an agent that ended its turn without a reply after a rejected `--message` invocation
- **WHEN** the retry prompt is sent
- **THEN** the prompt SHALL explain that the turn ended without a recorded reply and that `--message` is unsupported
- **AND** it SHALL instruct writing the payload to the session's absolute staging directory and passing it via `--message-file`
- **AND** it SHALL name the literal session id and absolute staging directory without unexpanded `$TMPDIR`/`$SESSION_ID` instruction tokens
- **AND** for non-email it SHALL include the full trusted `send-reply`, `react-message`, and `send-file` SKILL.md content; email SHALL include only supported `send-reply`/`send-file` guidance and grant-appropriate email instructions without reaction guidance

#### Scenario: Per-spawn retry carries the same literal guidance as pooled

- **GIVEN** a per-spawn session whose process environment exports a session `SESSION_ID`
- **WHEN** its missing-reply retry prompt is built
- **THEN** the retry text SHALL name the literal session id and absolute staging directory rather than shell tokens
- **AND** the prompt SHALL remain actionable if the agent ignores the environment entirely

#### Scenario: File-only session is not retried

- **GIVEN** an agent completes after successful `send-file` without a reply or reaction
- **WHEN** the missing-response check runs
- **THEN** the retry mechanism SHALL NOT trigger
- **AND** the session SHALL be successful with `fileSent: true`

#### Scenario: Retry prompt lists payload-file failure causes

- **GIVEN** an agent ends its turn without a recorded reply, reaction, or file send
- **WHEN** the retry prompt is sent
- **THEN** it SHALL state the absence of a recorded response
- **AND** it SHALL list rejected legacy `--message`/`--caption` flags, an unwritten payload, a payload outside the named absolute session staging directory, and previous skill-call errors whose output must be read
- **AND** it SHALL NOT equate an arbitrary script error with confirmed non-delivery

#### Scenario: Retry prompt gives the correct two-step example

- **GIVEN** an agent whose reply or file send failed before delivery under the payload-file contract
- **WHEN** the retry prompt is sent
- **THEN** it SHALL show writing the payload under the rendered absolute staging directory and invoking the script with the absolute payload-file path

#### Scenario: Ambiguous previous send remains ambiguous during retry

- **GIVEN** the registry has no recorded response after a transport failure that may have followed platform delivery
- **WHEN** the existing missing-response retry is offered
- **THEN** its instructions SHALL require available authoritative evidence to be inspected before considering another send
- **AND** unresolved ambiguity SHALL NOT authorize resending
- **AND** the corrective-turn limit SHALL remain one

#### Scenario: Email submission override

- **WHEN** any email path has a submitted or unknown durable operation for the current logical work
- **THEN** the generic missing-response predicate and quota rollback SHALL NOT authorize a new mail submission
- **AND** submitted third-party mail SHALL satisfy response accounting without writing normal reply anchors, while unknown SHALL return review-required without claiming successful delivery

### Requirement: Retry Prompt Content Contract

Ordinary corrective prompts SHALL explain the absence of a recorded response, list likely payload-file failures, and show the literal two-step recipe. A lint-rejection corrective prompt SHALL distinguish a recorded reaction from the missing text reply. Neither prompt SHALL treat missing state alone as proof of non-delivery.

#### Scenario: Retry prompt is instructive and agent-portable in every spawn shape

- **GIVEN** a per-spawn session and a pooled session that each ended a prompt turn without a recorded response
- **WHEN** each missing-reply retry prompt is built
- **THEN** both SHALL be instructive and SHALL carry the same literal guidance
- **AND** the prompt SHALL remain actionable even if the agent ignores its process environment entirely

#### Scenario: Retry prompt states the absence of a recorded response without claiming non-delivery

- **GIVEN** an agent that ends its turn without a recorded reply, reaction, or file send
- **WHEN** the retry prompt is sent
- **THEN** it SHALL state the absence of a recorded supported response
- **AND** it SHALL NOT treat missing state as proof of non-delivery

#### Scenario: Retry prompt lists the payload-file failure causes

- **GIVEN** an agent that ended its turn without a reply after a rejected `--message` invocation
- **WHEN** the retry prompt is sent
- **THEN** it SHALL list the rejected legacy `--message`/`--caption` flags, an unwritten payload, a payload outside the named absolute session staging directory, and a previous errored skill call whose output must be read
- **AND** it SHALL NOT equate an arbitrary script error with confirmed non-delivery

#### Scenario: Retry prompt gives the correct two-step example

- **GIVEN** an agent whose reply or file send failed before delivery under the payload-file contract
- **WHEN** the retry prompt is sent
- **THEN** it SHALL name the literal active Skill API session id and the absolute staging directory
- **AND** it SHALL show the correct two-step example: writing the payload under that rendered absolute staging directory with the edit/write tool and then invoking the skill with the payload-file flag naming the payload's absolute path

#### Scenario: Retry prompt includes the trusted skill instructions for the session kind

- **GIVEN** a non-email session and an email session
- **WHEN** their ordinary retry prompts are built
- **THEN** the non-email prompt SHALL include the full trusted `send-reply`, `react-message`, and `send-file` SKILL.md content
- **AND** the email prompt SHALL include only supported `send-reply`/`send-file` and grant-appropriate email instructions, with no reaction guidance

#### Scenario: Lint recovery corrects the same draft without another reaction

- **GIVEN** a recorded reaction and a trusted pre-delivery text lint rejection eligible for correction
- **WHEN** the lint-recovery prompt is built
- **THEN** it SHALL direct the agent to use the existing tool result to revise the same staged draft and rerun `send-reply` using the literal session id and the absolute filename from the rejected call
- **AND** it SHALL NOT request another reaction or substitute a different delivery skill
- **AND** it SHALL NOT copy checker output, payload contents, or the request's filename into the prompt

#### Scenario: Retry prompt instructions carry no unexpanded shell tokens

- **GIVEN** the rendered retry prompt in either spawn shape
- **WHEN** its payload-file and file-tool instructions are inspected
- **THEN** they SHALL contain no unexpanded `$TMPDIR`/`$SESSION_ID` instruction tokens

#### Scenario: Corrected sending only after confirmed pre-delivery failure

- **GIVEN** the retry prompt and a previous send whose outcome is uncertain or only partially delivered
- **WHEN** the prompt addresses another send
- **THEN** it SHALL permit corrected sending only after a confirmed pre-delivery failure
- **AND** it SHALL defer uncertain or partially delivered results to the owning delivery guidance
