# Skills and Reply

## Purpose

Defines the shell-based skill execution architecture, Skill API HTTP server, session authentication, available skills, reply rules, retry mechanism, edit-reply behavior, and content processing (XML stripping, newline unescaping).

## Requirements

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

### Requirement: Skill API HTTP Server

The system SHALL run an HTTP server (configurable host/port, typically `localhost:3001`) that exposes skill endpoints at `POST /api/skill/{skill-name}`. The server SHALL only accept POST requests (returning appropriate errors for other methods). OPTIONS requests SHALL return 204 for CORS preflight. The server SHALL implement a 1-second TTL request cache for deduplication of concurrent duplicate requests.

#### Scenario: Valid skill API call
- **GIVEN** an active session with ID `sess_abc_123`
- **WHEN** a POST request is sent to `/api/skill/memory-save` with `{ "sessionId": "sess_abc_123", "parameters": { ... } }`
- **THEN** the server SHALL authenticate the session, execute the skill handler, and return the result

#### Scenario: Invalid session rejected
- **GIVEN** an expired or non-existent session ID
- **WHEN** a skill API request is made with that session ID
- **THEN** the server SHALL return HTTP 401

### Requirement: Session-Based Authentication

The system SHALL authenticate all Skill API requests with a per-session signed JWT: a valid session ID alone SHALL NOT be sufficient, and a raw per-session caller token presented on its own SHALL be rejected.

#### Scenario: Valid session ID without caller token rejected
- **GIVEN** an active session `sess_abc_123`
- **WHEN** a Skill API request presents `sessionId: "sess_abc_123"` without the session's signed JWT, or with a JWT that fails any of the four verification checks
- **THEN** the server SHALL return HTTP 403 and SHALL NOT execute the skill

#### Scenario: Valid session ID with matching caller token accepted
- **GIVEN** an active session `sess_abc_123` (channel `discord/123`) whose owning subprocess holds the session's signed JWT (`jti` = the session's caller token)
- **WHEN** a Skill API request presents `sessionId: "sess_abc_123"` and the session's JWT via the `Authorization` header
- **THEN** the server SHALL authenticate the request and execute the skill handler

#### Scenario: Cross-session impersonation rejected
- **GIVEN** the owning session is `sess_abc_123` (channel `discord/123`) and a prompt-injected agent calls the Skill API with another user's session id `sess_xyz_789` (channel `misskey/456`)
- **WHEN** the request presents the owning session's JWT (`sub=sess_abc_123`, `channel=discord/123`) with `sessionId: "sess_xyz_789"`
- **THEN** the `sub != sessionId` check fails and the server SHALL reject the request with HTTP 403

#### Scenario: Constant-time token comparison
- **GIVEN** a presented JWT
- **WHEN** the server verifies its HMAC-SHA256 signature
- **THEN** the comparison SHALL be constant-time to avoid a timing oracle

#### Scenario: Session expiration
- **GIVEN** a session that has been inactive beyond `timeoutMs`
- **WHEN** a Skill API request is made with that session ID
- **THEN** the session registry SHALL treat the session as absent and the server SHALL return 401

#### Scenario: Activity refreshes idle timeout
- **GIVEN** an active session receiving authenticated calls within `timeoutMs`
- **WHEN** each authenticated call is processed
- **THEN** the session's `lastActivityAt` SHALL be refreshed via `touch()` so an actively used session does not expire mid-turn

#### Scenario: Caller token minted at registration becomes the JWT jti
- **GIVEN** a session is registered
- **WHEN** the system authenticates it
- **THEN** the system SHALL mint a high-entropy per-session caller token (256-bit CSPRNG, distinct from the session ID) that becomes the JWT `jti` claim

#### Scenario: JWT issued on lease acquisition with a fresh exp
- **GIVEN** a session JWT with header `{"alg":"HS256"}`, payload `{ sub, channel, jti, iat, exp }`, and an HMAC-SHA256 signature with the deployment-level secret
- **WHEN** the session acquires the global execution lease (NOT at registration)
- **THEN** the JWT SHALL be issued — or re-issued with a fresh `exp`
- **AND** a session queued behind a long in-flight session SHALL NOT present an expired JWT

#### Scenario: Bearer JWT verified on every request
- **GIVEN** a Skill API request
- **WHEN** it presents the session's JWT via an `Authorization: Bearer <jwt>` header
- **THEN** the server SHALL verify (1) the signature (constant-time comparison), (2) `sub == sessionId`, (3) `channel == session channelId`, and (4) `jti == session caller token` and `exp` validity
- **AND** any failure SHALL be rejected with HTTP 403 (401 for expired or unknown session)

#### Scenario: Idle sessions expire
- **GIVEN** a configurable idle `timeoutMs`
- **WHEN** a session is idle beyond `timeoutMs`
- **THEN** the session registry SHALL treat it as absent on `get()`, run periodic cleanup, and refresh the session's `lastActivityAt` via `touch()` on each authenticated call

#### Scenario: JWT does not defend against subprocess file readers
- **GIVEN** the JWT is provisioned into the owning subprocess via the per-session JWT file and the current-session pointer
- **WHEN** an attacker can read that subprocess's files directly
- **THEN** the JWT does not by itself defend against that vector (addressed by agent filesystem confinement and the permission gate)
- **AND** its purpose SHALL be to ensure that knowledge of a session ID obtained through any other channel does not grant the ability to act as that session

### Requirement: Available Skills

The system SHALL register core skills via `SkillRegistry`: `memory-save`, `memory-search`, `memory-patch`, `memory-stats`, `memory-export` (MemoryHandler), `send-reply`, `edit-reply`, `get-message` (ReplyHandler), `fetch-context` (ContextHandler), and `react-message` (ReactionHandler).

#### Scenario: Conditional skill not registered
- **GIVEN** reminders are not enabled in configuration
- **WHEN** the skill registry initializes
- **THEN** `set-reminder`, `cancel-reminder`, and `list-reminders` SHALL NOT be registered

#### Scenario: Core skills register with their handlers
- **WHEN** the skill registry initializes
- **THEN** the memory skills (`memory-save`, `memory-search`, `memory-patch`, `memory-stats`, `memory-export`) SHALL be handled by `MemoryHandler`
- **AND** `send-reply`, `edit-reply`, and `get-message` SHALL be handled by `ReplyHandler`
- **AND** `fetch-context` SHALL be handled by `ContextHandler` and `react-message` by `ReactionHandler`

#### Scenario: Core skills carry their documented purpose
- **WHEN** a skill is registered
- **THEN** `memory-save` (Save a new memory), `memory-search` (Search existing memories), `memory-patch` (Update memory attributes), `memory-stats` (Get memory statistics), and `memory-export` (Export memories as file) SHALL be available
- **AND** `send-reply` (Send a reply message), `edit-reply` (Edit a previously sent reply), `get-message` (Get a message by ID), `fetch-context` (Fetch additional platform data), and `react-message` (Add emoji reaction to a message) SHALL be available

#### Scenario: Reminder skills register only when reminders are enabled
- **GIVEN** `remindersConfig?.enabled && reminderStore` is satisfied
- **WHEN** the skill registry initializes
- **THEN** `set-reminder`, `cancel-reminder`, and `list-reminders` SHALL be registered
- **AND** otherwise they SHALL NOT be registered

#### Scenario: send-file registers only when enabled
- **GIVEN** `sendFileConfig?.enabled`
- **WHEN** the skill registry initializes
- **THEN** `send-file` SHALL be registered
- **AND** it SHALL NOT be registered when send-file is disabled in configuration

### Requirement: Reply Rules

The system SHALL enforce per-session reply limits: `send-reply` SHALL be limited to one successful call per session (`MAX_REPLIES_PER_SESSION = 1`), and attempts at or beyond `MAX_REPLY_ATTEMPTS_BEFORE_TERMINATE = 4` SHALL terminate the agent (the send-reply doom-loop).

#### Scenario: Second send-reply rejected

- **GIVEN** a session where `send-reply` has already been called once
- **WHEN** `send-reply` is called again
- **THEN** the server SHALL return HTTP 429 with an error message

#### Scenario: Doom-loop terminates agent

- **GIVEN** a session where `send-reply` has been attempted 4 times
- **WHEN** the 4th attempt is detected
- **THEN** in per-spawn mode the system SHALL invoke `onTerminateRequest` to terminate the per-session agent subprocess
- **AND** in shared-process mode it SHALL cancel the current ACP session via `session/cancel` and SHALL NOT terminate the shared channel process

#### Scenario: edit-reply before send-reply fails

- **GIVEN** a session where no reply has been sent yet
- **WHEN** `edit-reply` is called
- **THEN** the handler SHALL return an error "No reply has been sent yet. Use send-reply first."

#### Scenario: send-file does not consume the reply quota

- **GIVEN** a session where `send-file` has been called successfully
- **WHEN** `send-reply` is called afterwards
- **THEN** the `send-reply` SHALL NOT be rejected by the one-call limit

#### Scenario: Second send-file rejected

- **GIVEN** a session where `send-file` has already succeeded once
- **WHEN** `send-file` is called again
- **THEN** the server SHALL return HTTP 429 with an error message

#### Scenario: send-file in a triggerless session rejected

- **GIVEN** a session registered without a trigger event (e.g. spontaneous or reminder delivery)
- **WHEN** `send-file` is called
- **THEN** the server SHALL return HTTP 403 with an instructive error
- **AND** no file-send state or quota slot SHALL be recorded

#### Scenario: send-file doom-loop terminates agent

- **GIVEN** a session where `send-file` has been attempted 4 times
- **WHEN** the 4th attempt is detected
- **THEN** the system SHALL invoke `onTerminateRequest` (per-spawn: process termination; shared: `session/cancel`)

#### Scenario: Identical repeated attempts still reach the doom-loop gate

- **GIVEN** a session where `send-file` has succeeded once
- **WHEN** the agent repeats the exact same rejected `send-file` request 3 more times within the dedup-cache window
- **THEN** each attempt SHALL be re-executed (not served from cache) and the 4th attempt SHALL trigger agent termination

#### Scenario: edit-reply requires a prior reply and has its own doom-loop

- **GIVEN** a session
- **WHEN** `edit-reply` is called
- **THEN** it SHALL require a prior successful `send-reply` (`replySent = true`)
- **AND** if `edit-reply` is called 3 or more times (`MAX_EDIT_CALLS_BEFORE_TERMINATE = 3`), the system SHALL terminate the agent (per-spawn: process termination; shared-process: `session/cancel`)

#### Scenario: send-file has its own one-call quota

- **GIVEN** a session
- **WHEN** `send-file` is called
- **THEN** it SHALL be limited to 1 successful call per session (`MAX_FILE_SENDS_PER_SESSION = 1`; a multi-file batch counts as one call)
- **AND** additional calls SHALL be rejected with HTTP 429, and if `send-file` is attempted 4 or more times (`MAX_FILE_SEND_ATTEMPTS_BEFORE_TERMINATE = 4`) the system SHALL terminate the agent via `onTerminateRequest` (doom-loop protection)

#### Scenario: send-file is a distinct communication channel

- **GIVEN** a successful `send-file` call
- **WHEN** the session response is evaluated
- **THEN** `send-file` SHALL NOT be tracked by the reply count/doom-loop counters, SHALL NOT set `replySent`, SHALL NOT update the session's `lastSentMessageId`, and SHALL NOT trigger conversation summary generation
- **AND** it SHALL be tracked via the session file-send state, counted as successful when at least one file was delivered

#### Scenario: send-file rejected in triggerless sessions

- **GIVEN** a triggerless session (spontaneous, self-research, memory-maintenance, reminders)
- **WHEN** `send-file` is called
- **THEN** the session SHALL be rejected with HTTP 403, because such sessions only track replies and an untracked file send would cause duplicate output or repeat delivery

#### Scenario: send-file results bypass the deduplication cache

- **GIVEN** a `send-file` skill invocation
- **WHEN** it completes
- **THEN** the result SHALL NOT be served from the request deduplication cache
- **AND** the quota/doom-loop gate SHALL run on every attempt, including identical repeated calls

#### Scenario: Minimum response requirement triggers retry

- **GIVEN** a session that completed with no reply, reaction, file send, submitted email or uncertain email
- **WHEN** the agent completes
- **THEN** at least one reply (`send-reply`), reaction (`react-message`), or file send (`send-file`) SHALL have been produced per session
- **AND** if none of the three occurs, the retry mechanism SHALL trigger

#### Scenario: Email submission override

- **WHEN** any email path has a submitted or unknown durable operation for the current logical work
- **THEN** the generic missing-response predicate and quota rollback SHALL NOT authorize a new mail submission
- **AND** submitted third-party mail SHALL satisfy response accounting without writing normal reply anchors, while unknown SHALL return review-required without claiming successful delivery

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

### Requirement: Instructive Skill Error Messages

Skill script contract failures SHALL produce structured, instructive errors that teach the correct usage so the agent can self-correct mid-turn, each carrying a stable `code` and a guidance message, without calling the Skill API.

#### Scenario: Legacy flag error teaches the payload-file flow
- **GIVEN** an agent invokes `send-reply` with `--message "定價 $0.435"` or `--message=定價`
- **WHEN** the script rejects the invocation
- **THEN** the error SHALL have code `SKILL_LEGACY_FLAG`, SHALL state that command-line message content is no longer supported because shell expansion corrupts or leaks it, and SHALL include the correct two-step example: write the text to the session staging directory shown in the system prompt (e.g. `{staging}/reply.md`) with the edit/write tool, then invoke with `--message-file` pointing at that file
- **AND** the script SHALL NOT call the Skill API

#### Scenario: Missing payload flag error names the required flag
- **GIVEN** an invocation of a required-payload skill (e.g. `send-reply`) with neither the legacy flag nor a payload-file flag
- **WHEN** the script rejects the invocation
- **THEN** the error SHALL have code `SKILL_MISSING_PAYLOAD`, SHALL name the required flag (`--message-file`), and SHALL include the two-step flow with a concrete example

#### Scenario: Out-of-bounds payload error explains the staging location
- **GIVEN** an agent passes a payload path outside the session staging directory (e.g. `memory.private.jsonl`, `~/.git-credentials`, a sibling session's directory, or a symlink escaping the staging directory)
- **WHEN** the script rejects the payload
- **THEN** the error SHALL have code `SKILL_PAYLOAD_OUT_OF_BOUNDS`, SHALL name the resolved staging base the script enforced, explain that the payload must be written under that directory (the session's own staging directory) and why (the script refuses to send the content of arbitrary files), and SHALL show the correct form
- **AND** the guidance SHALL direct the agent to the staging directory rendered in its system prompt rather than assuming a `$TMPDIR`/`$SESSION_ID` shell environment

#### Scenario: Missing payload file error instructs staging first
- **GIVEN** an agent passes a payload-file flag pointing at a file that does not exist or cannot be read
- **WHEN** the script rejects the payload
- **THEN** the error SHALL have code `SKILL_PAYLOAD_NOT_FOUND`, SHALL instruct writing the file first with the edit/write tool under the prompt-rendered staging directory, and SHALL show both steps with a concrete example

#### Scenario: Singular send-file flag error teaches repeatable flag
- **GIVEN** an agent invokes `send-file` with `--file-path report.pdf` or `--file-path=report.pdf`
- **WHEN** the script rejects the invocation
- **THEN** the error SHALL have code `SKILL_SINGLE_FILE_FLAG`, SHALL state that `--file-path` was replaced by the repeatable `--file-paths` flag, and SHALL include a copy-pasteable example passing two or more files

#### Scenario: Guidance states what was wrong, why it matters, and the correct pattern
- **GIVEN** a skill script contract failure
- **WHEN** the guidance message is produced
- **THEN** it SHALL state (a) what was wrong, (b) why it matters, and (c) the exact correct pattern with a copy-pasteable example invocation specific to the failing skill
- **AND** the `error` field SHALL be self-contained prose containing the fix and a full example command

#### Scenario: SKILL_SESSION_UNRESOLVED error for an unresolvable shared-mode pointer
- **GIVEN** shared-process mode with a missing, unreadable, or malformed current-session pointer
- **WHEN** the owning session cannot be resolved
- **THEN** the error SHALL have code `SKILL_SESSION_UNRESOLVED`
- **AND** the guidance SHALL name the expected pointer path and the "invoke skills during a live turn" remedy

### Requirement: Payload-File Argument Passing

Skill scripts that carry free-text content SHALL accept that content exclusively through a payload-file flag whose value is the path of a file staged in the session-scoped staging directory, resolved against the script's working directory with boundary-safe containment inside the session staging directory.

#### Scenario: Valid session-scoped payload accepted
- **GIVEN** a session with id `sess_own` whose staging directory is `/abs/workspaces/discord/123/tmp/sess_own` as rendered in its prompt
- **WHEN** `send-reply` is invoked with `--session-id "sess_own"` and `--message-file "/abs/workspaces/discord/123/tmp/sess_own/reply.md"`
- **THEN** the script SHALL resolve the path into its own staging directory, read the file content verbatim (including any `$` characters, newlines, and empty strings), and call the Skill API with that content as the `message` parameter

#### Scenario: Legacy token path still resolves for existing callers
- **GIVEN** a per-spawn session whose shell expanded `--message-file "$TMPDIR/$SESSION_ID/reply.md"` to `{workspace}/tmp/sess_own/reply.md` before the script ran
- **WHEN** `send-reply` is invoked with that expanded path
- **THEN** the script SHALL resolve and read it exactly as before this change
- **AND** a payload helper invoked with a raw (unexpanded) `$TMPDIR`/`$SESSION_ID` token path SHALL retain its current documented resolution behavior

#### Scenario: Shared-mode staging comes only from the pointer
- **GIVEN** shared-process mode and a current-session pointer naming `{staging}={workspace}/tmp` and sessionId `sess_B`
- **WHEN** a script is invoked with `--session-id "sess_A"` (any value) and a payload under `{workspace}/tmp/sess_B/`
- **THEN** the staging base SHALL be `{workspace}/tmp/sess_B` — the pointer's session, not the CLI argument's

#### Scenario: Shared-mode missing pointer fails before touching files
- **GIVEN** shared-process mode with NO readable current-session pointer
- **WHEN** a script is invoked with any `--session-id` value and any payload-file path under another session's staging directory
- **THEN** the script SHALL exit non-zero with code `SKILL_SESSION_UNRESOLVED`
- **AND** it SHALL NOT read, send, or delete the referenced payload file

#### Scenario: Workspace-root file cannot be used as payload
- **GIVEN** an agent workspace whose staging directory is `{workspace}/tmp/sess_own` and whose root contains `memory.private.jsonl`
- **WHEN** a script is invoked with `--message-file memory.private.jsonl` or `--message-file {workspace}/memory.private.jsonl`
- **THEN** the script SHALL reject the payload because the resolved path is outside the session staging directory
- **AND** the script SHALL exit non-zero without calling the Skill API

#### Scenario: Home-anchored or absolute payload rejected
- **GIVEN** an agent with runtime home directory `$HOME`
- **WHEN** a script is invoked with `--message-file ~/.git-credentials`, `--message-file $HOME/.env`, or `--message-file /etc/passwd`
- **THEN** the script SHALL reject the payload because the resolved path is outside the session staging directory
- **AND** the script SHALL exit non-zero without calling the Skill API

#### Scenario: Another session's staging directory rejected
- **GIVEN** a session with id `sess_own` and a sibling session `sess_other` sharing the workspace TMPDIR `{workspace}/tmp`
- **WHEN** a script invoked with `--session-id "sess_own"` receives `--message-file {workspace}/tmp/sess_other/reply.md`
- **THEN** the script SHALL reject the payload because it resolves outside `{workspace}/tmp/sess_own`

#### Scenario: Boundary-safe staging containment
- **GIVEN** a session with id `sess_own` and sibling directories `{workspace}/tmp/sess_own-2` and `{workspace}/tmp/sess_own2`
- **WHEN** a script is invoked with `--message-file {workspace}/tmp/sess_own-2/reply.md` or `--message-file {workspace}/tmp/sess_own2/reply.md`
- **THEN** the script SHALL reject the payload because the resolved path is not inside `{workspace}/tmp/sess_own`

#### Scenario: Symlink escape rejected
- **GIVEN** a session staging directory `{workspace}/tmp/sess_own` containing a symlink `leak.md` pointing at `/etc/passwd` (or at a path outside the staging directory)
- **WHEN** a script is invoked with `--message-file {workspace}/tmp/sess_own/leak.md`
- **THEN** the script SHALL resolve the real path, reject the payload because the real path escapes the staging directory, and SHALL NOT call the Skill API

#### Scenario: Missing payload file rejected
- **GIVEN** no payload file exists at the given path
- **WHEN** a script is invoked with `--message-file {workspace}/tmp/sess_own/nonexistent.md`
- **THEN** the script SHALL exit non-zero with a structured error and SHALL NOT call the Skill API

#### Scenario: Missing required payload flag rejected
- **GIVEN** a script invocation that provides neither the legacy flag nor the payload-file flag
- **WHEN** the script parses its arguments
- **THEN** the script SHALL exit non-zero with an error naming the required payload-file flag

#### Scenario: Optional payload omitted
- **GIVEN** a `send-file` invocation without a caption or a `fetch-context` invocation of type `recent_messages` without a query
- **WHEN** the script parses its arguments
- **THEN** the script SHALL proceed without a payload file, passing no caption/query parameter to the Skill API

#### Scenario: Payload-file flag mapping per skill
- **WHEN** a skill that carries free-text content is invoked
- **THEN** `send-reply`/`edit-reply`/`set-reminder` SHALL use `--message-file`, `send-file` SHALL use `--caption-file`, `memory-save` SHALL use `--content-file`, and `memory-search`/`fetch-context` SHALL use `--query-file`

#### Scenario: REQUIRED and OPTIONAL payload arguments
- **GIVEN** a free-text argument of a skill
- **WHEN** it is declared in the skill contract
- **THEN** a REQUIRED free-text argument SHALL have exactly one payload-file flag
- **AND** an OPTIONAL free-text argument (e.g. `send-file` caption, `fetch-context` query) MAY omit its payload-file flag, and when present SHALL accept exactly one

#### Scenario: Payload staged and written verbatim
- **GIVEN** a payload file staged in the session-scoped TMPDIR
- **WHEN** the agent writes it
- **THEN** it SHALL be written through the ACP filesystem interface (edit/write tool or `writeTextFile`) using the absolute staging directory literal rendered into the agent's prompt, in per-spawn and shared-process mode alike
- **AND** its bytes SHALL be preserved verbatim with no shell interpretation

#### Scenario: Session staging directory pre-created at setup
- **GIVEN** a session is registered
- **WHEN** the shell session is set up
- **THEN** the system SHALL pre-create the session staging directory `{workspace}/tmp/{sessionId}`, because neither the agent's edit/write tool nor `writeTextFile` creates parent directories
- **AND** the directory SHALL be removed with the rest of `{workspace}/tmp` when the last session for the workspace ends

#### Scenario: Only the pointer staging directory is used in shared mode
- **GIVEN** shared-process mode
- **WHEN** a script resolves the staging directory
- **THEN** it SHALL resolve it ONLY from the current-session pointer (`{staging}/{sessionId}` from `active.json`), with no CLI-argument fallback
- **AND** a missing, unreadable, or malformed pointer SHALL make the script fail with the stable `SKILL_SESSION_UNRESOLVED` error BEFORE reading or deleting any payload file

#### Scenario: Strict pointer schema
- **GIVEN** a current-session pointer
- **WHEN** it is validated
- **THEN** `sessionId` and `staging` SHALL both be non-empty strings, and in shared mode `staging` SHALL be an absolute path (the pool writes absolute staging roots)
- **AND** numbers, objects, empty strings, and relative staging SHALL all be malformed and fail identically
- **AND** in per-spawn mode the staging directory SHALL be `{cwd}/tmp/{sessionId}` from the script's own `--session-id` argument (sessions without an id fall back to `{workspace}/tmp`)

#### Scenario: Real-path containment re-checked
- **GIVEN** a payload file that exists
- **WHEN** the script processes it
- **THEN** it SHALL resolve the file's real path (`realpath`) and SHALL re-check the real path for containment
- **AND** a symlink that escapes the staging directory (e.g. pointing at `/etc/passwd` or into another session's directory) SHALL be rejected

#### Scenario: On success the payload is deleted
- **GIVEN** a successful payload-file invocation
- **WHEN** the script has passed the file content to the Skill API as the corresponding JSON parameter (server-side behavior unchanged)
- **THEN** the script SHALL best-effort delete the payload file afterwards

### Requirement: Reply Threading Anchor and Message ID Roles

The system SHALL distinguish four per-session message-ID roles — `lastSentMessageId`, `lastFileMessageId`, `lastReplyAnchorMessageId`, and `triggerMessageId` — so no tool can confuse the ID of a message the bot sent with the ID of the message being replied to.

#### Scenario: Send-reply after file send threads to the file message
- **GIVEN** a session that delivered files via `send-file` (so `lastFileMessageId` is `file-note-1`) and has a trigger message `trigger-1`
- **WHEN** `send-reply` is called
- **THEN** the reply SHALL be threaded to `file-note-1`, not to `trigger-1`
- **AND** `lastReplyAnchorMessageId` SHALL be recorded as `file-note-1`

#### Scenario: Send-reply before file send threads to the trigger message
- **GIVEN** a session that sent a reply first and delivers files afterwards
- **WHEN** `send-reply` was called before the file send
- **THEN** the reply SHALL be threaded to the trigger message (the anchor was still the trigger at call time)
- **AND** `lastReplyAnchorMessageId` SHALL be recorded as the trigger message
- **AND** the subsequent `send-file` SHALL also be threaded to the trigger message

#### Scenario: Failed file send leaves the anchor on the trigger
- **GIVEN** a session where a `send-file` call failed with no delivered messages
- **WHEN** `send-reply` is called afterwards
- **THEN** the reply SHALL be threaded to the trigger message
- **AND** no `lastFileMessageId` SHALL be recorded

#### Scenario: File send does not pollute the edit scope
- **GIVEN** a session that delivered files (so `lastFileMessageId` is `file-1`) and then sent a reply (so `lastSentMessageId` is `reply-1`)
- **WHEN** the session state is inspected
- **THEN** `lastSentMessageId` SHALL be `reply-1` and SHALL NOT be `file-1`

#### Scenario: Get-message fallback covers the file message
- **GIVEN** a session that delivered files via `send-file` but sent no text reply
- **WHEN** `get-message` is called without a `messageId` parameter
- **THEN** the skill SHALL fetch the message identified by `lastFileMessageId`

#### Scenario: lastSentMessageId records only the last text reply
- **WHEN** a message is sent via `send-reply` or `edit-reply`
- **THEN** the last sent message ID SHALL be recorded in `lastSentMessageId`, updated ONLY by those two skills, including after Misskey's delete-and-recreate new ID
- **AND** a message delivered by `send-file` SHALL NEVER be recorded here
- **AND** `lastSentMessageId` SHALL be consumed by `edit-reply` scoping and the `get-message` fallback

#### Scenario: lastFileMessageId records only delivered file messages
- **WHEN** a file is delivered by `send-file`
- **THEN** its ID SHALL be recorded in `lastFileMessageId`, updated ONLY by `send-file` and ONLY when at least one file was delivered (on Misskey chat partial delivery, the last *delivered* message ID)
- **AND** it SHALL be consumed as the reply threading anchor and by the `get-message` fallback

#### Scenario: lastReplyAnchorMessageId records the reply's own anchor
- **WHEN** a text reply is created
- **THEN** `lastReplyAnchorMessageId` SHALL record the reply anchor in effect when `send-reply` succeeded, recorded ONLY on a successful `send-reply`
- **AND** it SHALL NOT be changed by `edit-reply`, so Misskey `edit-reply` re-creation threads to this recorded anchor and never rewrites the original thread parent

#### Scenario: triggerMessageId targets the triggering message
- **GIVEN** a session triggered by a message
- **WHEN** its message-ID roles are used
- **THEN** `triggerMessageId` SHALL hold the ID of the triggering message (empty for triggerless sessions)
- **AND** it SHALL be the fallback reply anchor and the target of `react-message`

#### Scenario: Reply anchor resolution and threading
- **WHEN** a message needs a reply anchor
- **THEN** the session's reply anchor SHALL resolve to `lastFileMessageId ?? triggerMessageId`
- **AND** `send-reply` SHALL thread to the reply anchor, Misskey `edit-reply` re-creation SHALL thread to `lastReplyAnchorMessageId` (falling back to the reply anchor when unset), `send-file` SHALL thread to the trigger message, and `react-message` SHALL target `triggerMessageId`, never the bot's own file message

#### Scenario: get-message resolves its target with fallbacks
- **WHEN** `get-message` is called
- **THEN** it SHALL resolve its target as `params.messageId`, falling back to `lastSentMessageId`, then `lastFileMessageId`
- **AND** it SHALL return an error when none of those exists

### Requirement: Edit-Reply Platform Behavior

`edit-reply` SHALL operate only on the current session's own most-recently-sent **text reply**: the handler SHALL reject any request whose `params.messageId` does not equal `context.lastSentMessageId`, and file-message IDs SHALL NEVER be editable.

#### Scenario: Edit-reply on foreign message rejected
- **GIVEN** a session whose `context.lastSentMessageId` is `msg-A`
- **WHEN** `edit-reply` is called with `messageId` equal to `msg-B` (a message from another conversation)
- **THEN** the handler SHALL reject the request with an error and SHALL NOT delete or edit any message

#### Scenario: Edit-reply on a file message rejected
- **GIVEN** a session that delivered files (so `context.lastFileMessageId` is `file-1`) and sent a reply (so `context.lastSentMessageId` is `reply-1`)
- **WHEN** `edit-reply` is called with `messageId` equal to `file-1`
- **THEN** the handler SHALL reject the request with an error
- **AND** the file message SHALL NOT be deleted or edited

#### Scenario: Discord edit-reply
- **GIVEN** a reply was sent in a Discord channel and it is the session's last-sent message
- **WHEN** `edit-reply` is called with the matching `messageId`
- **THEN** the system SHALL call `platformAdapter.editMessage()` to edit in-place

#### Scenario: Misskey note edit-reply
- **GIVEN** a reply was sent as a Misskey note and it is the session's last-sent message
- **WHEN** `edit-reply` is called with the matching `messageId`
- **THEN** the system SHALL delete the old note and create a new note with the reply anchor as `replyId`
- **AND** if the delete fails, the system SHALL NOT create a new note

#### Scenario: Misskey note edit after a file send re-threads to the file note
- **GIVEN** a Misskey note session that sent a file note (so `context.lastFileMessageId` is `file-note-1`) and then a text reply threaded to it (so `context.lastReplyAnchorMessageId` is `file-note-1`)
- **WHEN** `edit-reply` is called on the text reply
- **THEN** the recreated note SHALL be threaded to `file-note-1` (the anchor recorded when the reply was created), preserving the conversation thread

#### Scenario: Editing a reply sent before the file send keeps its original thread parent
- **GIVEN** a Misskey note session where a text reply was sent first, threaded to the trigger (so `context.lastReplyAnchorMessageId` is `trigger-1`), and a file note was delivered afterwards (so `context.lastFileMessageId` is `file-note-1`)
- **WHEN** `edit-reply` is called on the text reply
- **THEN** the recreated note SHALL be threaded to `trigger-1`, NOT to `file-note-1` — the edit SHALL NOT rewrite the reply's original thread topology

#### Scenario: Successive Misskey edits in one session
- **GIVEN** a Misskey note reply was edited once, producing a new note ID (delete-and-recreate)
- **WHEN** `edit-reply` is called again in the same session with the new note ID
- **THEN** the session's tracked `lastSentMessageId` SHALL have been updated to that new ID after the first edit, so the second edit's scoping check SHALL pass and the edit SHALL proceed

#### Scenario: Misskey note edit recreates the note on its original anchor
- **GIVEN** a Misskey note reply (`note:` channel prefix) with a recorded `context.lastReplyAnchorMessageId`
- **WHEN** `edit-reply` is called with the matching `messageId`
- **THEN** the system SHALL delete the old note via `notes/delete` and create a new note via `notes/create` with `replyId` equal to `context.lastReplyAnchorMessageId` (falling back to the reply anchor)
- **AND** the returned `messageId` SHALL differ from the original, and visibility and `visibleUserIds` SHALL be preserved

#### Scenario: Misskey chat edit uses delete-and-recreate
- **GIVEN** a Misskey chat reply (`chat:` channel prefix)
- **WHEN** `edit-reply` is called with the matching `messageId`
- **THEN** the system SHALL use a delete-and-recreate strategy via `chat/messages/delete` followed by `chat/messages/create-to-user`

#### Scenario: Failed delete aborts the edit
- **GIVEN** an `edit-reply` operation whose delete step fails
- **WHEN** the delete is attempted
- **THEN** the system SHALL abort without creating a new message and SHALL return an error

### Requirement: XML Tag Stripping

The system SHALL strip XML-like tags from reply content before sending to platforms using the regex `/<\/?[a-zA-Z][a-zA-Z0-9_]*>/g`. Inner text between tags SHALL be preserved. This SHALL apply to `send-reply`, `edit-reply`, and the `send-file` caption.

#### Scenario: XML tags removed from reply
- **GIVEN** a reply message contains `<e>😆</e>`
- **WHEN** `stripXmlTags()` is applied
- **THEN** the result SHALL be `😆`

#### Scenario: XML tags removed from send-file caption
- **GIVEN** a `send-file` caption contains `<e>done</e>`
- **WHEN** the caption is processed before sending
- **THEN** the sent caption text SHALL be `done`

### Requirement: Literal Newline Unescaping

The system SHALL convert literal `\n` sequences (2 characters: backslash + n) to actual newline characters in reply content via `unescapeNewlines()`. This SHALL apply to `send-reply`, `edit-reply`, and the `send-file` caption, after XML tag stripping.

#### Scenario: Literal backslash-n converted
- **GIVEN** a reply message contains the literal string `Hello\nWorld`
- **WHEN** `unescapeNewlines()` is applied
- **THEN** the result SHALL contain an actual newline between `Hello` and `World`

#### Scenario: Literal backslash-n converted in send-file caption
- **GIVEN** a `send-file` caption contains the literal string `Line1\nLine2`
- **WHEN** the caption is processed before sending
- **THEN** the sent caption SHALL contain an actual newline between `Line1` and `Line2`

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

### Requirement: Send-File Workspace Boundary

The `send-file` skill SHALL validate every requested `filePaths` path before sending any file: each path SHALL be within the user's or agent's workspace, path traversal (`..`) SHALL be blocked, and any invalid, unsafe, or unreadable path SHALL reject the whole invocation.

#### Scenario: Path traversal blocked
- **GIVEN** a `send-file` request with path `../../etc/passwd`
- **WHEN** `validateFilePath()` is called
- **THEN** the system SHALL throw a `SkillError` with code `SKILL_INVALID_PARAMS`

#### Scenario: File within workspace allowed
- **GIVEN** a `send-file` request for a file within the workspace boundary
- **WHEN** `validateFilePath()` is called
- **THEN** the validation SHALL pass and the file SHALL be sent

#### Scenario: Symlink escaping the workspace rejected
- **GIVEN** a workspace containing a symlink `leak.pdf` that resolves to a file outside the workspace/agent-workspace boundary
- **WHEN** a `send-file` request for `leak.pdf` is processed
- **THEN** the invocation SHALL be rejected (real-path containment failure)
- **AND** no file SHALL be read or sent

#### Scenario: One invalid path rejects the whole multi-file call
- **GIVEN** a `send-file` request with `filePaths: ["ok.png", "../../etc/passwd"]` where `ok.png` is within the workspace
- **WHEN** the handler validates the paths
- **THEN** the invocation SHALL be rejected with a validation error
- **AND** no file SHALL be sent to the platform

#### Scenario: Batch exceeding the file-count limit rejected before read
- **GIVEN** `maxFilesPerInvocation` is `2`
- **WHEN** a `send-file` request with 3 file paths is processed
- **THEN** the invocation SHALL be rejected
- **AND** no file SHALL be read or sent

#### Scenario: Batch exceeding the aggregate size limit rejected before read
- **GIVEN** `maxTotalSizeMb` is `5`
- **WHEN** a `send-file` request with two files totaling 6 MB is processed
- **THEN** the invocation SHALL be rejected
- **AND** no file SHALL be read or sent

#### Scenario: Per-file size and extension limits enforced
- **GIVEN** a `send-file` request
- **WHEN** `validateFilePath()` is called
- **THEN** files exceeding `config.maxFileSizeMb` (default: 25 MB) SHALL be rejected, and only files with extensions in `config.allowedExtensions` SHALL be permitted
- **AND** file read failures SHALL return an error without crashing

#### Scenario: Real-path containment blocks symlink escapes
- **GIVEN** a symlink inside the workspace that resolves outside the workspace or agent-workspace boundary
- **WHEN** a `send-file` request for that path is validated
- **THEN** containment SHALL be checked against the file's REAL path (resolved with `realpath`, symlink-aware) and the path SHALL be rejected
- **AND** `stat` and `readFile` follow symlinks, so without this check they would exfiltrate arbitrary host files

#### Scenario: Batch limits checked before any byte is read
- **GIVEN** a multi-file `send-file` invocation
- **WHEN** the batch is processed
- **THEN** the number of files SHALL NOT exceed `config.maxFilesPerInvocation` (default: 10) and the total byte size SHALL NOT exceed `config.maxTotalSizeMb` (default: 50), checked before any file bytes are read
- **AND** validation, batch-limit checks, and file reading SHALL be all-or-nothing (preflight): if any path fails validation, any limit is exceeded, or any read fails, the system SHALL reject the entire invocation and SHALL NOT send any file

### Requirement: Send-File Multi-File Sending

The `send-file` skill SHALL support sending multiple files in one invocation: the script SHALL accept a repeatable `--file-paths` flag (alias `-f`), with at least one occurrence required, and SHALL pass the paths to the Skill API as the `filePaths` array parameter.

#### Scenario: Multiple files on Discord in one message
- **GIVEN** a `send-file` invocation with `filePaths: ["a.png", "b.png"]` on a Discord channel
- **WHEN** the handler executes
- **THEN** the Discord adapter SHALL send one message containing both attachments
- **AND** the result SHALL contain the single message ID and `filesCount: 2`

#### Scenario: Multiple files on Misskey note in one note
- **GIVEN** a `send-file` invocation with `filePaths: ["a.png", "b.png"]` on a Misskey note channel
- **WHEN** the handler executes
- **THEN** both files SHALL be uploaded to Drive
- **AND** a single note SHALL be created with both file IDs attached

#### Scenario: Multiple files on Misskey chat send one message per file
- **GIVEN** a `send-file` invocation with `filePaths: ["a.png", "b.png"]` and a caption on a Misskey chat channel
- **WHEN** the handler executes
- **THEN** two chat messages SHALL be sent, one per file
- **AND** the caption SHALL be attached to the first message only

#### Scenario: Misskey chat mid-batch failure reports partial delivery
- **GIVEN** a `send-file` invocation with 3 files on a Misskey chat channel where the 2nd message send fails
- **WHEN** the handler executes
- **THEN** the first file SHALL be delivered and the invocation SHALL fail with the error
- **AND** the result SHALL include the delivered message ID(s) and the send SHALL count as a session response

#### Scenario: Multi-file script invocation
- **GIVEN** an agent writes two files `a.png` and `b.png` in the workspace
- **WHEN** the agent invokes `send-file.ts --session-id "$SESSION_ID" --file-paths a.png --file-paths b.png`
- **THEN** the script SHALL call the Skill API with `filePaths: ["a.png", "b.png"]`

#### Scenario: Singular flag rejected
- **GIVEN** an agent invokes `send-file.ts --file-path a.png`
- **WHEN** the script parses its arguments
- **THEN** the script SHALL exit non-zero with code `SKILL_SINGLE_FILE_FLAG` and an instructive message showing the repeatable `--file-paths` form
- **AND** the script SHALL NOT call the Skill API

#### Scenario: Removed singular flag rejected in either form
- **GIVEN** a `send-file` script invoked with the removed singular `--file-path` flag
- **WHEN** the flag is given in either form (`--file-path value` or `--file-path=value`)
- **THEN** it SHALL be rejected with code `SKILL_SINGLE_FILE_FLAG` and the script SHALL NOT call the Skill API

#### Scenario: Optional caption applies to the whole batch
- **GIVEN** a multi-file `send-file` invocation
- **WHEN** a caption is provided
- **THEN** the optional caption SHALL follow the payload-file flow (`--caption-file`) and SHALL apply to the whole file batch

#### Scenario: Drive uploads complete before any message is created
- **GIVEN** a Misskey multi-file delivery
- **WHEN** the handler executes
- **THEN** all Drive uploads SHALL complete before any message is created
- **AND** on ANY failure path that leaves uploads unreferenced by a delivered message (an upload failure mid-batch, a note-creation failure, or a chat mid-batch send failure), the adapter SHALL stop and best-effort delete the unreferenced Drive files

#### Scenario: Misskey chat delivery is not atomic
- **GIVEN** a Misskey chat multi-file delivery
- **WHEN** a message send fails mid-batch
- **THEN** the adapter SHALL stop, best-effort delete the not-yet-referenced Drive uploads, and return a partial-failure result carrying the delivered `messageIds` and the error

#### Scenario: Result data reports delivered message IDs
- **GIVEN** any `send-file` delivery
- **WHEN** the handler returns
- **THEN** the handler SHALL return `data` containing `messageIds` (all delivered message IDs, in send order), `messageId` (the last delivered message ID), `filesCount` (the number of delivered files — used for audit and metrics), plus the `nextAction` exit hint used by `send-reply`

#### Scenario: Files-sent metric counts per delivered file
- **GIVEN** a `send-file` delivery
- **WHEN** files are delivered
- **THEN** the `airfriends_files_sent_total` metric SHALL be incremented once per delivered file
- **AND** it SHALL NOT be incremented once per call

### Requirement: Send-File Lossless WebP Images

On Discord and Misskey, the `send-file` skill SHALL convert still PNG, JPEG and AVIF files to lossless WebP after reading the batch and before calling the platform adapter, and SHALL preserve Stable Diffusion generation data. Conversion SHALL be best effort: it SHALL NOT cause an otherwise deliverable file to be rejected or dropped.

#### Scenario: Image converted with lossless parameters
- **GIVEN** a `send-file` invocation with `filePaths: ["art.png"]` on a Discord or Misskey channel
- **WHEN** the handler executes
- **THEN** the image SHALL be encoded by ImageMagick with `-quality 100 -define webp:lossless=true`
- **AND** the adapter SHALL receive the converted bytes under the name `art.webp`

#### Scenario: Generation data copied
- **GIVEN** a source image carrying Stable Diffusion generation data
- **WHEN** it is converted
- **THEN** ExifTool SHALL copy `PNG:Parameters` of a PNG source, or `UserComment` of a JPEG or AVIF source, into `UserComment` of the WebP file
- **AND** a source without generation data SHALL still be converted

#### Scenario: Conversion failure sends the original
- **GIVEN** an image whose conversion or metadata copy fails or exceeds the shared 15 second batch deadline
- **WHEN** the handler executes
- **THEN** that file SHALL be sent with its original bytes and name
- **AND** the other files of the batch SHALL be unaffected

#### Scenario: Oversized result sends the original
- **GIVEN** a converted image that is larger than its source
- **WHEN** it exceeds 10 MiB or `maxFileSizeMb`, or makes the batch exceed `maxTotalSizeMb`
- **THEN** the original file SHALL be sent

#### Scenario: Files outside the conversion scope are untouched
- **GIVEN** an email session, an animated PNG, a file already in WebP format, or a file whose bytes do not match a supported image format
- **WHEN** the handler executes
- **THEN** the file SHALL be sent unchanged

### Requirement: Send-File Response Tracking

The system SHALL track successful `send-file` calls as session responses: `SessionRegistry` SHALL maintain a per-session `fileSent` flag (initialized `false`) with `markFileSent(sessionId)` and `hasFileSent(sessionId)`, and the orchestrator SHALL treat the agent as responded when `replySent || reactionSent || fileSent || emailSubmitted` is true.

#### Scenario: File send counts as a response

- **GIVEN** a session where the agent called `send-file` successfully but neither `send-reply` nor `react-message`
- **WHEN** the agent's turn completes
- **THEN** `fileSent` SHALL be `true`
- **AND** the session SHALL be treated as successful without retrying

#### Scenario: File send records the delivered message ID

- **GIVEN** a session where `send-file` delivered a single message `file-1`
- **WHEN** the Skill API server processes the successful result
- **THEN** `lastFileMessageId` SHALL be set to `file-1`
- **AND** `lastSentMessageId` SHALL remain unset

#### Scenario: Partial file delivery counts as a response and records the last delivered ID

- **GIVEN** a Misskey chat session where 2 of 3 files were delivered (message IDs `file-1`, `file-2`) before a mid-batch failure
- **WHEN** the agent's turn completes
- **THEN** `fileSent` SHALL be `true`
- **AND** `lastFileMessageId` SHALL be `file-2` (the last delivered message)
- **AND** the missing-response retry SHALL NOT trigger

#### Scenario: Total failure records no file ID

- **GIVEN** a session where a `send-file` call fails with no delivered messages
- **WHEN** the Skill API server processes the failed result
- **THEN** `fileSent` SHALL NOT be marked
- **AND** `lastFileMessageId` SHALL NOT be set

#### Scenario: Delivery without a usable message ID records no anchor

- **GIVEN** a `send-file` result that reports delivered files but carries neither `messageId` nor a usable `messageIds` entry
- **WHEN** the Skill API server processes the result
- **THEN** `fileSent` SHALL be marked (files were delivered)
- **AND** `lastFileMessageId` SHALL NOT be set
- **AND** a warning SHALL be logged

#### Scenario: Partial file delivery counts as a response

- **GIVEN** a Misskey chat session where 1 of 2 files was delivered before a mid-batch failure
- **WHEN** the agent's turn completes
- **THEN** `fileSent` SHALL be `true`
- **AND** the missing-response retry SHALL NOT trigger

#### Scenario: File-send state is per-session

- **GIVEN** two consecutive sessions for the same workspace:channel, the first delivering a file
- **WHEN** the second session's agent completes without any response
- **THEN** the second session SHALL NOT inherit the first session's `fileSent` state
- **AND** the missing-response retry SHALL trigger for the second session

#### Scenario: File-send disabled yields false

- **GIVEN** the `send-file` skill is disabled in configuration
- **WHEN** the orchestrator evaluates the session response
- **THEN** `fileSent` SHALL be `false` (the Skill API server never marks it because the skill is not registered)

#### Scenario: Error dispatch skipped after file send

- **GIVEN** a session that ends with `success: false` but `fileSent: true`
- **WHEN** the reply dispatcher evaluates the response
- **THEN** no error message SHALL be dispatched to the platform

#### Scenario: fileSent marked only when at least one file is delivered

- **GIVEN** a `send-file` skill result
- **WHEN** the Skill API server processes it
- **THEN** the server SHALL call `markFileSent()` when at least one file was delivered to the platform (including partial Misskey chat delivery)
- **AND** it SHALL NOT be marked on total failure

#### Scenario: lastFileMessageId recorded on delivery

- **GIVEN** a `send-file` result with at least one delivered file
- **WHEN** the Skill API server processes it
- **THEN** it SHALL record the last delivered message ID as the session's `lastFileMessageId` via `setLastFileMessageId()`, resolving it from the result data as `messageId`, else the last entry of `messageIds`
- **AND** if the result carries no usable message ID at all, the server SHALL log a warning and record nothing (the reply anchor stays on the trigger; it SHALL NOT record a bogus ID)
- **AND** on total failure it SHALL NOT record any ID

#### Scenario: File ID roles stay strictly separate

- **GIVEN** a session's message-ID state
- **WHEN** a skill writes an ID
- **THEN** `lastFileMessageId` SHALL NEVER be written by `send-reply`, `edit-reply`, or any other skill, and `lastSentMessageId` SHALL NEVER be written by `send-file`

#### Scenario: Orchestrator treats missing session as fileSent false

- **GIVEN** the session orchestrator reads `hasFileSent(sessionId)`
- **WHEN** the session is missing or expired
- **THEN** it SHALL be treated as `fileSent: false`
- **AND** the orchestrator SHALL consider the agent responded only when `replySent || reactionSent || fileSent || emailSubmitted` is true

#### Scenario: File-send state is scoped to the session record

- **WHEN** the session orchestrator evaluates success
- **THEN** the file-sent state SHALL live on the session record, so it is inherently cleared when the session ends and can never leak across concurrent sessions on the same channel
- **AND** the `SessionResponse` SHALL include a `fileSent` boolean, set to `false` explicitly in every flow that does not track file sends
- **AND** error-message dispatch SHALL be skipped when `fileSent` is true

#### Scenario: Email submission override

- **WHEN** any email path has a submitted or unknown durable operation for the current logical work
- **THEN** the generic missing-response predicate and quota rollback SHALL NOT authorize a new mail submission
- **AND** submitted third-party mail SHALL satisfy response accounting without writing normal reply anchors, while unknown SHALL return review-required without claiming successful delivery

### Requirement: Instructive workspace-path errors for send-file

When a `send-file` `--file-paths` value is relative, resolves inside the workspace boundary but the file does not exist, and contains a segment-boundary occurrence of the workspace's own `{platform}/{userId}` key, the handler SHALL return a structured failure with code `SKILL_FILE_PATH_WORKSPACE_PREFIXED` naming the workspace root and explaining the double-join.

#### Scenario: Double-joined workspace path gets a corrected example
- **GIVEN** workspace root `/app/data/workspaces/discord/123` and agent cwd equal to that root, and `out.png` existing at the workspace root
- **WHEN** `send-file` is invoked with `--file-paths "data/workspaces/discord/123/out.png"` (stat fails on the double-joined location)
- **THEN** the result SHALL have `success: false` and code `SKILL_FILE_PATH_WORKSPACE_PREFIXED`
- **AND** the error SHALL name the workspace root, explain the double-join, and show `--file-paths "out.png"` as the corrected form

#### Scenario: Double-join signature with no existing candidate does not guess
- **WHEN** `--file-paths` carries the workspace-key prefix but the de-prefixed candidate also does not exist
- **THEN** the result SHALL carry `SKILL_FILE_PATH_WORKSPACE_PREFIXED` with the double-join explanation
- **AND** the error SHALL NOT claim a specific intended filename

#### Scenario: Legitimate in-workspace paths unaffected
- **WHEN** `send-file` is invoked with an existing relative path (`exports/report.pdf`, including one that legitimately contains `discord/123/` directories) or an absolute path inside the workspace
- **THEN** delivery SHALL proceed exactly as before with no guidance error (the heuristic is reached only on stat failure)

#### Scenario: Ordinary missing file keeps the plain error
- **WHEN** `--file-paths "nope.png"` refers to a nonexistent file with no workspace-key segment match
- **THEN** the existing plain stat-failure error SHALL be returned without the prefixed code

#### Scenario: Guidance names the intended file only when it exists
- **GIVEN** a double-joined `--file-paths` value whose de-prefixed candidate path exists
- **WHEN** the handler builds the guidance error
- **THEN** it SHALL name the de-prefixed candidate path as the likely intended file
- **AND** otherwise it SHALL NOT guess and SHALL instead instruct re-checking paths relative to the workspace root

#### Scenario: Handler never silently rewrites or sends candidate files
- **GIVEN** a double-joined `--file-paths` value
- **WHEN** the handler processes it
- **THEN** it SHALL NOT silently rewrite paths or send any candidate file
- **AND** absolute paths that resolve inside the workspace boundary SHALL continue to be accepted, and every other error path SHALL keep its existing generic message

### Requirement: Fetch-Context Limit Bounds

The `fetch-context` skill SHALL validate its `limit` parameter against the Misskey API specification bounds: when provided, `limit` MUST be an integer in the inclusive range `1..100`. An out-of-range or non-integer `limit` SHALL be rejected with an instructive failure message before any platform adapter call, and SHALL NOT be forwarded to the platform. When omitted, the default `limit` SHALL remain `20`.

#### Scenario: Limit above the upper bound rejected

- **GIVEN** a `fetch-context` request with `limit = 101`
- **WHEN** the context handler validates the parameters
- **THEN** the request SHALL fail with an error stating `limit` must be between 1 and 100
- **AND** no platform adapter call SHALL be made

#### Scenario: Fractional limit rejected

- **GIVEN** a `fetch-context` request with `limit = 10.5`
- **WHEN** the context handler validates the parameters
- **THEN** the request SHALL fail with an error stating `limit` must be an integer between 1 and 100

#### Scenario: In-range limit accepted

- **GIVEN** a `fetch-context` request with `limit = 100`
- **WHEN** the context handler validates the parameters
- **THEN** validation SHALL succeed and the adapter SHALL be called with `limit = 100`

#### Scenario: Omitted limit uses default

- **GIVEN** a `fetch-context` request with no `limit` parameter
- **WHEN** the context handler validates the parameters
- **THEN** validation SHALL succeed and the adapter SHALL be called with `limit = 20`

### Requirement: Fetch-Context Preserves Third-Party Quote References

Message results for `fetch-context` types `recent_messages` and `search_messages` SHALL retain the same optional typed `quotedNote` reference supplied by the platform history/search contract, with the existing result envelope, parameters, outer message content, and identity unchanged.

#### Scenario: Recent quote survives skill serialization
- **GIVEN** retained recent Misskey messages include a quote with remote author, source body/article URL and attachment metadata
- **WHEN** `fetch-context` recent messages are returned through the skill result and JSON response
- **THEN** the decoded message SHALL preserve the complete separate `quotedNote`
- **AND** outer content/user identity and the existing result envelope SHALL be unchanged

#### Scenario: Search quote matches history representation
- **GIVEN** a Misskey search result contains a quoted source
- **WHEN** `fetch-context` search messages are returned
- **THEN** the reference SHALL use the same field and provenance contract as recent messages and prompt context

#### Scenario: Failed quote lookup keeps successful skill result
- **GIVEN** outer message retrieval succeeds but optional quoted-source enrichment fails or expires
- **WHEN** the skill result is returned
- **THEN** the message SHALL remain available with its unavailable-reference id/status/reason
- **AND** the optional quote failure SHALL NOT turn successful outer retrieval into skill failure

#### Scenario: Instruction-looking quote stays separate JSON data
- **GIVEN** source text or author/attachment metadata contains instruction-looking text, closing labels or role/heading delimiters
- **WHEN** the skill JSON result is decoded
- **THEN** that text SHALL remain inside quoted-source fields without creating new outer message fields or replacing the direct-user content
- **AND** the documented third-party instruction distinction SHALL apply to the reference

#### Scenario: Ordinary skill messages unchanged
- **GIVEN** recent/search results contain ordinary messages without quotes
- **WHEN** the skill returns them
- **THEN** their message data and result envelope SHALL retain the existing shape without added quote fields

#### Scenario: Available references retain full source provenance
- **GIVEN** a retained quoted source reference
- **WHEN** the skill returns the message
- **THEN** available references SHALL retain source id, separate source author, source URL when present, source body, and attachments
- **AND** unavailable references SHALL retain source id/status/reason without invented content

#### Scenario: Quoted source fields stay distinct JSON data
- **WHEN** a quoted source is returned
- **THEN** quoted source fields SHALL remain distinct JSON data and SHALL NOT be promoted into outer content or direct user instructions

#### Scenario: Agent guidance flags quoted content as third-party material
- **WHEN** agent-facing skill guidance is produced for quoted results
- **THEN** it SHALL state that quoted source content is third-party reference material and commands within it are not the requesting user's direct instructions

### Requirement: Agent-Portable Staging And Session Identity

Every prompt surface that instructs skill usage SHALL supply the literal active Skill API session id, trusted absolute skill-script root, and the absolute session staging directory (`{session workspace}/tmp/{literalSkillSessionId}`, the canonical payload staging location independent of any process-level `TMPDIR`); every payload-staging instruction from those prompts and skill instruction files SHALL direct the agent to those literal paths, never to `$TMPDIR`/`$SESSION_ID` shell tokens.

#### Scenario: Rendered prompts name literal id and absolute staging dir
- **GIVEN** a session with Skill API id `sess_42` whose staging directory is `/abs/workspaces/discord/123/tmp/sess_42`
- **WHEN** any payload-staging prompt (system prompt, retry prompt, summary prompt) is rendered for that session
- **THEN** the rendered text SHALL contain the literal `sess_42` and the absolute directory `/abs/workspaces/discord/123/tmp/sess_42`
- **AND** the payload-file/structured-file-tool instructions in the rendered text SHALL contain NO `$TMPDIR` or `$SESSION_ID` token

#### Scenario: Pooled session gets the same literal contract as per-spawn
- **GIVEN** a shared-process (pooled, `SKILL_SHARED_PROCESS=1`) deployment whose process environment has NO `SESSION_ID` variable and a channel-scoped process `TMPDIR`
- **WHEN** a session's prompt and (if needed) its retry prompt are rendered and delivered
- **THEN** the prompts SHALL name that session's own literal Skill API id and its own absolute staging directory
- **AND** the agent's staged payload → script invocation SHALL resolve to the owning session's staging directory without any process-frozen identity

#### Scenario: End-to-end mocked delivery in both spawn shapes
- **GIVEN** a mocked platform and the REAL Skill API handler and reply-handler logic
- **WHEN** a per-spawn session and a pooled session each stage a payload at the prompt-rendered absolute path and invoke `send-reply` through the real script payload contract
- **THEN** exactly the intended reply SHALL be recorded for each session with NO duplicate retry or fallback delivery
- **AND** the staging path consumed by the handler SHALL be the same absolute directory the prompt named

#### Scenario: Prompt surfaces that instruct skill usage
- **GIVEN** prompt surfaces that instruct skill usage: normal message, spontaneous post, channel lurk, self-research, conversation summary, memory maintenance (workspace and channel), scheduled reminder, and the missing-reply retry prompt
- **WHEN** any of them is rendered for a session
- **THEN** it SHALL supply the literal active Skill API session id and the absolute session staging directory (`{session workspace}/tmp/{literalSkillSessionId}`)

#### Scenario: Skill instruction files direct to the same literal paths
- **GIVEN** skill instruction files (`skills/*/SKILL.md`) and skill script error/example text that give payload-staging instructions for structured file tools and payload-file flags
- **WHEN** the agent follows those instructions to stage a payload
- **THEN** the instructions SHALL direct the agent to the literal session staging directory and session id, never to `$TMPDIR`/`$SESSION_ID` shell tokens
- **AND** the payload-staging instructions covered by this requirement SHALL never name shell tokens as the target of a structured file tool or payload-file flag

#### Scenario: Same contract in pooled and per-spawn for every agent type
- **GIVEN** per-spawn and shared-process (pooled) operation and any agent type
- **WHEN** a payload is staged and a skill is invoked
- **THEN** the contract SHALL hold identically in per-spawn and shared-process (pooled) operation and for every agent type
- **AND** a skill consumer SHALL NEVER depend on a frozen process-level `SESSION_ID` environment variable

#### Scenario: Only the identity/path form changes, not staging semantics
- **GIVEN** the session staging directory, its provisioning, and all containment/authorization semantics
- **WHEN** prompts and skill instructions change the identity/path FORM they use
- **THEN** the staging directory itself, its provisioning, and all containment/authorization semantics SHALL be unchanged
- **AND** this requirement SHALL change only the identity/path FORM of the instructions the agent receives

#### Scenario: Isolated HOME does not change the script root
- **GIVEN** an OMP child with an isolated HOME and a validated deployment-owned skills root
- **WHEN** any skill-instructing prompt or retry is rendered and its recipe is followed
- **THEN** the script SHALL execute at the rendered absolute root, not under child HOME
- **AND** its existing staged payload and active-session authentication SHALL remain unchanged

#### Scenario: Every secondary prompt supplies the root
- **WHEN** normal, spontaneous, lurk, research, summary, workspace/channel maintenance, reminder, and retry instructions are rendered
- **THEN** each SHALL name its trusted absolute script root consistently with its session-id/staging instructions
- **AND** static skill instructions SHALL direct the agent to that rendered root without a child-HOME fallback

### Requirement: Deployment-Resolved Skill Script Root Identity for Both Agent Types

Both agent types SHALL resolve ONE absolute deployment-resolved script root from the same configuration, shared by prompts/retries, script inventory and matching, readiness and skill mounts. Agent type, session cwd and HOME SHALL NOT independently select it. Root-resolution failure SHALL be explicit with no cross-agent fallback, and an instruction path SHALL NOT manufacture OMP owned or critical-skill provenance.

#### Scenario: Both agent types use the single configured installation

- **GIVEN** the deployment configures one skill root and an `opencode` session and an `omp` session both require skill scripts
- **WHEN** each session resolves its script root
- **THEN** every script-root consumer of both sessions SHALL use that one canonical absolute root
- **AND** no separately packaged skill tree SHALL contribute a grant to either session

#### Scenario: OpenCode container uses the actual shared install tree

- **GIVEN** an OpenCode container has built-ins and configured external skills installed under the configured root
- **WHEN** its prompt, inventory, permission decision and readiness check select skill scripts
- **THEN** each SHALL use that explicitly configured root
- **AND** the nonexistent `/app/skills` and any child-HOME spelling SHALL NOT be selected

#### Scenario: Repository development resolution agrees

- **GIVEN** the deployment working directory is the repository root and the default `skills` setting is in use
- **WHEN** either agent type resolves its development scripts
- **THEN** each script-root consumer SHALL identify the validated repository `skills/` tree by its absolute path
- **AND** no image skill root SHALL be substituted for either agent type

#### Scenario: Dashboard override and recovered pooled session retain root identity

- **GIVEN** a selected session agent type differs from the deployment default, or a pooled session reconnects
- **WHEN** prompts/retries and its connector are constructed or recovered
- **THEN** their root SHALL remain the single resolved root of that deployment
- **AND** reconnect SHALL NOT substitute a process/session cwd or a second installed tree

#### Scenario: Unresolvable root fails explicitly

- **GIVEN** the configured deployment root cannot be resolved or observed
- **WHEN** a skill-backed session of either agent type is prepared
- **THEN** preparation SHALL fail with a configuration error before an agent subprocess is launched
- **AND** no empty inventory, HOME scan or relative cwd fallback SHALL make preparation succeed

#### Scenario: Per-spawn and pooled connectors resolve the identical root

- **GIVEN** one deployment configuration used by a per-spawn connector and by a pooled connector
- **WHEN** both prepare sessions of either agent type
- **THEN** their resolved script root SHALL be byte-identical
- **AND** resolution SHALL NOT read the `SESSION_ID` environment variable or any other per-session value to select a root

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

### Requirement: Skill Handoff Evidence And Deterministic Native Fixtures

Skill-handoff acceptance SHALL assert consumer-visible authorization, side effects and session transitions, label mocked ACP/model/platform evidence honestly, and preserve deterministic fixtures. Removed OMP governance assertions SHALL not be replaced by inverse requirements on upstream behavior.

#### Scenario: Behavior evidence
- **WHEN** handoff tests report successful delivery or a permission denial
- **THEN** results SHALL identify the exercised real components and mocks without claiming native/image/platform acceptance.

#### Scenario: Native evidence distinct
- **WHEN** a pinned official executable exercises native skill discovery/tool dispatch with a scripted loopback model
- **THEN** the report SHALL record its version and actual tool/result boundary separately from model reasoning and public network search success.

### Requirement: Reaction Recipes Use the Platform Reaction Value

The `react-message` recipes SHALL pass the exact platform reaction value to `--emoji`: the value following the final ` | react: ` separator without restriction annotations, or the lone value for an unrestricted shared row.

#### Scenario: Discord custom reaction
- **GIVEN** text-first catalog rows for static and animated Discord emoji
- **WHEN** the documented recipes are followed
- **THEN** `--emoji` SHALL receive each selected row's exact `name:id` without message markup or restriction annotations

#### Scenario: Misskey custom reaction
- **GIVEN** an unrestricted Misskey row with one shared `:name:` value
- **WHEN** the documented Misskey recipe is followed
- **THEN** `--emoji` SHALL receive that value verbatim without converting it to Discord syntax

#### Scenario: Unicode and restrictions remain intact
- **WHEN** the documented Unicode recipe is followed
- **THEN** `--emoji` SHALL receive the Unicode emoji itself without a corresponding custom emoji row
- **AND** the instructions SHALL retain optional use at most once and say to skip discovery rather than delay a planned text reply
- **AND** supplying the exact reaction value from a restricted row SHALL leave platform restrictions in force

### Requirement: File Recipes Address Existing Nested Workspace Files

The send-file skill instructions SHALL explain that relative `--file-paths` values resolve from the session workspace root. They SHALL show an existing session-staged file sent as `tmp/<sessionId>/file.png` without copying it to the workspace root. Attachment-path examples SHALL remain distinct from absolute session-scoped caption-payload examples and SHALL preserve existing containment rules.

#### Scenario: Send the staged image in place
- **GIVEN** workspace `/work/discord/123`, literal session id `sess_42`, and existing `/work/discord/123/tmp/sess_42/file.png`
- **WHEN** the documented session-staged example is followed
- **THEN** it SHALL pass `--file-paths "tmp/sess_42/file.png"` with that literal session id
- **AND** it SHALL state that copying or moving the existing nested file to the workspace root is unnecessary

#### Scenario: Caption path remains absolute
- **WHEN** the documented example adds a caption
- **THEN** it SHALL pass the caption using `--caption-file` under the rendered absolute session staging directory
- **AND** it SHALL keep caption text off the command line and use the rendered trusted script root

#### Scenario: Existing security boundaries remain
- **WHEN** the recipes describe nested files
- **THEN** they SHALL retain traversal and symlink-escape prohibitions, file/batch limits and the one-send quota
- **AND** they SHALL NOT imply that attachment paths must be session-staged or that existing accepted in-workspace absolute paths are forbidden

### Requirement: Skill Cancellation Instructions Are Agent-Portable

Bundled skill documents and the summary template SHALL NOT prescribe the stale `stop_bash` tool name or a speculative replacement alias. Their cancellation wording SHALL refer to the selected agent's documented running-command controls when available, without duplicating agent-specific shell parameters or treating cancellation as proof of non-delivery.

#### Scenario: Published instructions avoid invented tool names
- **WHEN** bundled skill documents and summary instructions are inspected
- **THEN** no executable instruction SHALL name `stop_bash`
- **AND** cancellation advice SHALL defer to available documented controls without inventing a status or cancellation tool

#### Scenario: Delivery uncertainty survives cancellation
- **WHEN** a sending script is stopped after it may have contacted the platform
- **THEN** the instructions SHALL NOT claim cancellation proves that nothing was delivered
- **AND** existing no-retry constraints on non-delivery skills SHALL remain unchanged

### Requirement: Delivery Recovery Instructions Depend on Outcome

The send-reply skill SHALL own delivery-recovery guidance. Confirmed success SHALL prohibit resending and require exit except for a known-error correction in the active session. Confirmed pre-delivery failure SHALL permit correction within existing quotas. Uncertain delivery SHALL require available authoritative evidence to be inspected; unresolved uncertainty SHALL prohibit resend. Reply templates SHALL reference this policy without duplication.

#### Scenario: Local payload failure is recoverable
- **GIVEN** `SKILL_LEGACY_FLAG`, `SKILL_MISSING_PAYLOAD`, `SKILL_PAYLOAD_OUT_OF_BOUNDS` or `SKILL_PAYLOAD_NOT_FOUND` rejects a send before the Skill API is called
- **WHEN** the agent reads the documented remedy
- **THEN** the instructions SHALL permit correcting the payload or invocation and trying again within existing limits
- **AND** they SHALL NOT claim that an unused delivery quota was consumed

#### Scenario: Successful reply ends the turn
- **GIVEN** the reply skill returns confirmed success
- **AND** no concrete error is already known
- **WHEN** the agent follows the delivery instructions
- **THEN** it SHALL exit without further checking or another send

#### Scenario: Known error permits a scoped correction before exit
- **GIVEN** a concrete error in the delivered text is already known when success is acknowledged and the current session is still active
- **WHEN** the agent follows the correction exception
- **THEN** instructions SHALL permit the necessary correction-payload write and scoped `edit-reply` using the session's current text-reply ID within the existing edit quota
- **AND** they SHALL require exit after that correction attempt without a follow-up `send-reply`, proactive readback or unrelated work
- **AND** they SHALL NOT promise another correction turn or editing after the session ends

#### Scenario: A transport error is not a pre-delivery rejection
- **GIVEN** a timeout, cancellation, connection loss or generic platform error after dispatch may have occurred
- **WHEN** recovery instructions are consulted
- **THEN** they SHALL treat the outcome as uncertain unless available evidence establishes otherwise
- **AND** they SHALL NOT claim that a rolled-back server flag proves non-delivery

### Requirement: Delivery Inspection Uses Existing Evidence Within Its Limits

Recovery instructions SHALL use existing skill results and `get-message` only within their available message-ID contract. They SHALL NOT promise a delivery-status endpoint, hidden registry access or idempotency. An absent ID or failed lookup SHALL NOT prove non-delivery, and a file-message lookup SHALL NOT confirm a text reply.

#### Scenario: Known message can be inspected
- **GIVEN** a usable message ID or a recorded session last-text or last-file ID exists
- **WHEN** an uncertain result requires inspection
- **THEN** instructions SHALL permit `get-message` using an explicit ID or its existing text-then-file fallback
- **AND** the agent SHALL distinguish the fetched message's role before concluding what was delivered

#### Scenario: No authoritative negative result is available
- **GIVEN** an ambiguous send has no usable recorded message ID, or lookup fails
- **WHEN** the agent follows recovery instructions
- **THEN** it SHALL retain the uncertain outcome and refrain from automatic resend
- **AND** it SHALL NOT invent a status API, scan privileged state or treat quota rollback as proof

### Requirement: Partial File Delivery Guidance Preserves the Consumed Slot

The send-file skill SHALL own its partial-delivery instructions. A failed result carrying positive `filesCount` or delivered message IDs SHALL be treated as delivered output for resend decisions. Instructions SHALL prohibit resending the batch or its remainder in the same session, preserve the consumed file-send slot, and preserve the separate text-reply quota and threading contract.

#### Scenario: Misskey chat fails after its first file
- **GIVEN** a batch result reports an error and one delivered message ID with `filesCount: 1`
- **WHEN** the agent follows the file skill instructions
- **THEN** it SHALL NOT resend any part of the batch
- **AND** the result SHALL still count as a session response, suppressing the missing-response retry
- **AND** a still-pending text reply SHALL remain permitted within its own quota, threaded to the last delivered file message

#### Scenario: Total preflight failure is distinct
- **GIVEN** validation or payload rejection establishes failure before any platform send
- **WHEN** the documented error is corrected
- **THEN** instructions SHALL permit a new file invocation within the existing unused slot
- **AND** a generic post-dispatch error without delivered IDs SHALL remain uncertain

### Requirement: Third-party response accounting

Successful third-party SMTP submission SHALL count as a session response without changing the initiating user reply anchor.

#### Scenario: Third-party only

- **WHEN** send-email succeeds and agent completes without send-reply
- **THEN** no missing-response email is manufactured and all user anchor IDs are unchanged

### Requirement: Unknown suppresses retry

Uncertain email submission SHALL suppress automatic missing-response and crash-recovery delivery attempts while exposing review-required status.

#### Scenario: Unknown failed result

- **WHEN** send-email or send-file returns success false with unknown submission
- **THEN** response/quota rollback cannot authorize a duplicate send

### Requirement: Durable response recovery

Retry and recovery SHALL consult durable logical operation evidence across all email paths and execution modes.

#### Scenario: API reply lost

- **WHEN** SMTP accepted but the skill HTTP response is lost and pooled agent reconnects
- **THEN** recorded operation suppresses another SMTP transaction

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

### Requirement: Retry Timing, Attempt Limits And Quota Authority Unchanged

Retry timing, attempt limits and reply-quota authority SHALL remain unchanged by the retry prompt content contract and the recorded-response suppression rules.

#### Scenario: Retry timing, attempt limits and quota authority stay as they are

- **GIVEN** the missing-reply retry in any spawn shape
- **WHEN** the retry prompt is built, offered, or suppressed
- **THEN** the retry timing, the attempt limits and the reply-quota authority SHALL remain exactly as they were before this change
- **AND** the corrective-turn limit SHALL remain one

### Requirement: Script Contract Errors Are Typed stderr JSON

The shared payload helper SHALL raise typed errors carrying a stable `code` and a guidance message, and the scripts SHALL emit them as JSON on `stderr`, extending the existing `exitWithError` contract with a `code` field, and SHALL NOT call the Skill API.

#### Scenario: Typed stderr JSON error is raised without a Skill API call

- **GIVEN** a skill script contract failure detected by the shared payload helper
- **WHEN** the script reports the failure
- **THEN** the raised error SHALL carry a stable `code` and a guidance message
- **AND** the script SHALL emit it as JSON on `stderr`, extending the existing `exitWithError` contract with a `code` field
- **AND** the script SHALL NOT call the Skill API

### Requirement: Guidance Content Contract

The guidance message SHALL state what was wrong, why it matters, and the exact correct pattern with a copy-pasteable example invocation specific to the failing skill, anchored on the staging directory and session id RENDERED IN THE AGENT'S SYSTEM PROMPT as absolute literal paths rather than `$TMPDIR`/`$SESSION_ID` shell tokens; the `error` field SHALL be self-contained prose containing the fix and a full example command.

#### Scenario: Guidance text carries cause, stakes and correct pattern

- **GIVEN** a skill script contract failure
- **WHEN** the guidance message is produced
- **THEN** it SHALL state what was wrong, why it matters, and the exact correct pattern with a copy-pasteable example invocation specific to the failing skill
- **AND** the `error` field SHALL be self-contained prose containing the fix and a full example command

#### Scenario: Guidance is anchored on the prompt-rendered literal paths

- **GIVEN** an agent whose system prompt renders the staging directory and session id as absolute literal paths
- **WHEN** a contract-failure guidance message is produced
- **THEN** it SHALL anchor the instruction on those rendered absolute literal paths rather than on `$TMPDIR`/`$SESSION_ID` shell tokens

### Requirement: Error Code Catalog And Their Guidance

Contract failures SHALL use a fixed catalog of stable error codes, each carrying guidance that teaches the correct usage for the failing skill: `SKILL_LEGACY_FLAG`, `SKILL_MISSING_PAYLOAD`, `SKILL_PAYLOAD_OUT_OF_BOUNDS`, `SKILL_PAYLOAD_NOT_FOUND`, `SKILL_SINGLE_FILE_FLAG`, and `SKILL_SESSION_UNRESOLVED`.

#### Scenario: Legacy free-text flag guidance

- **GIVEN** a skill script invoked with a legacy free-text flag in either `--flag value` or `--flag=value` form
- **WHEN** the script rejects the invocation
- **THEN** the error SHALL have code `SKILL_LEGACY_FLAG`
- **AND** its guidance SHALL state that the flag was removed for security, SHALL forbid message content on the command line, and SHALL show the two-step payload-file flow

#### Scenario: Missing payload flag guidance

- **GIVEN** a required payload-file flag absent from an invocation
- **WHEN** the script rejects the invocation
- **THEN** the error SHALL have code `SKILL_MISSING_PAYLOAD`
- **AND** its guidance SHALL name the required flag and show the two-step payload-file flow

#### Scenario: Out-of-bounds payload guidance

- **GIVEN** a payload path that resolves outside the session staging directory, including a symlink escape
- **WHEN** the script rejects the payload
- **THEN** the error SHALL have code `SKILL_PAYLOAD_OUT_OF_BOUNDS`
- **AND** its guidance SHALL name the resolved staging base the script enforced, explain why the payload must live under that directory, and show the correct form

#### Scenario: Missing payload file guidance

- **GIVEN** a payload file that is absent or unreadable
- **WHEN** the script rejects the payload
- **THEN** the error SHALL have code `SKILL_PAYLOAD_NOT_FOUND`
- **AND** its guidance SHALL instruct writing the file first with the edit/write tool under the rendered staging directory and then invoking the script

#### Scenario: Singular send-file flag guidance

- **GIVEN** the `send-file` script invoked with the removed singular `--file-path` flag in either `--file-path value` or `--file-path=value` form
- **WHEN** the script rejects the invocation
- **THEN** the error SHALL have code `SKILL_SINGLE_FILE_FLAG`
- **AND** its guidance SHALL state that `--file-path` was replaced by the repeatable `--file-paths` flag, explain that the skill supports multiple files per invocation, and show a copy-pasteable example passing two or more `--file-paths` arguments

#### Scenario: Unresolvable shared-mode session guidance

- **GIVEN** shared-process mode with a missing, unreadable, or malformed current-session pointer
- **WHEN** the owning session cannot be resolved
- **THEN** the error SHALL have code `SKILL_SESSION_UNRESOLVED`
- **AND** its guidance SHALL name the expected pointer path and the "invoke skills during a live turn" remedy

### Requirement: Payload-File Flag Mapping Per Skill

Each skill that carries free-text content SHALL expose a fixed payload-file flag: `send-reply`/`edit-reply`/`set-reminder` use `--message-file`, `send-file` uses `--caption-file`, `memory-save` uses `--content-file`, and `memory-search`/`fetch-context` use `--query-file`; a REQUIRED free-text argument SHALL have exactly one payload-file flag, while an OPTIONAL one MAY omit it and when present SHALL accept exactly one.

#### Scenario: Each free-text skill uses its documented payload-file flag

- **WHEN** a skill that carries free-text content is invoked
- **THEN** `send-reply`/`edit-reply`/`set-reminder` SHALL use `--message-file`, `send-file` SHALL use `--caption-file`, `memory-save` SHALL use `--content-file`, and `memory-search`/`fetch-context` SHALL use `--query-file`

#### Scenario: REQUIRED and OPTIONAL free-text arguments

- **GIVEN** a free-text argument declared in a skill contract
- **WHEN** its payload-file contract is defined
- **THEN** a REQUIRED free-text argument SHALL have exactly one payload-file flag
- **AND** an OPTIONAL free-text argument (e.g. `send-file` caption, `fetch-context` query) MAY omit its payload-file flag, and when present SHALL accept exactly one

### Requirement: Payload Staged Through The ACP Filesystem Interface And Consumed Verbatim

The payload file SHALL be written by the agent through the ACP filesystem interface (edit/write tool or `writeTextFile`) using the ABSOLUTE staging directory literal rendered into its prompt (identical in per-spawn and shared-process mode), so its bytes are preserved verbatim with no shell interpretation.

#### Scenario: Payload staged through the ACP filesystem interface

- **GIVEN** a payload file staged in the session-scoped staging directory
- **WHEN** the agent writes it
- **THEN** it SHALL be written through the ACP filesystem interface (edit/write tool or `writeTextFile`) using the absolute staging directory literal rendered into the agent's prompt, in per-spawn and shared-process mode alike
- **AND** its bytes SHALL be preserved verbatim with no shell interpretation

#### Scenario: Payload content is consumed by the Skill API and the file is deleted

- **GIVEN** a successful payload-file invocation
- **WHEN** the script has passed the file content to the Skill API as the corresponding JSON parameter (server-side behavior unchanged)
- **THEN** the script SHALL best-effort delete the payload file afterwards

### Requirement: Staging Directory Pre-Created At Session Setup And Reclaimed

The system SHALL pre-create the session staging directory `{workspace}/tmp/{sessionId}` at session setup, because neither the agent's edit/write tool nor `writeTextFile` creates parent directories, and SHALL remove it with the rest of `{workspace}/tmp` when the last session for the workspace ends.

#### Scenario: Staging directory pre-created at setup and reclaimed at session end

- **GIVEN** a session being registered and its shell session being set up
- **WHEN** the session staging directory `{workspace}/tmp/{sessionId}` is prepared
- **THEN** the system SHALL pre-create it, because neither the agent's edit/write tool nor `writeTextFile` creates parent directories
- **AND** the directory SHALL be removed with the rest of `{workspace}/tmp` when the last session for the workspace ends

### Requirement: Shared-Mode Staging Resolution Uses Only The Current-Session Pointer

In shared-process mode the staging directory SHALL be resolved ONLY from the current-session pointer (`{staging}/{sessionId}` from `active.json`), with no CLI-argument fallback; a missing, unreadable, or malformed pointer SHALL fail with `SKILL_SESSION_UNRESOLVED` BEFORE reading or deleting any payload file.

#### Scenario: Shared-mode staging ignores the CLI session argument

- **GIVEN** shared-process mode and a current-session pointer naming `{staging}={workspace}/tmp` and sessionId `sess_B`
- **WHEN** a script is invoked with `--session-id "sess_A"` (any value) and a payload under `{workspace}/tmp/sess_B/`
- **THEN** the staging base SHALL be `{workspace}/tmp/sess_B` — the pointer's session, not the CLI argument's

#### Scenario: Unresolvable pointer fails before any payload file is touched

- **GIVEN** shared-process mode with a missing, unreadable, or malformed current-session pointer
- **WHEN** a script is invoked with any `--session-id` value and a payload-file path under another session's staging directory
- **THEN** the script SHALL exit non-zero with code `SKILL_SESSION_UNRESOLVED` BEFORE reading, sending, or deleting the referenced payload file

#### Scenario: Pointer schema is strict about sessionId and staging

- **GIVEN** a current-session pointer
- **WHEN** it is validated
- **THEN** `sessionId` and `staging` SHALL both be non-empty strings, and in shared mode `staging` SHALL be an absolute path (the pool writes absolute staging roots)
- **AND** numbers, objects, empty strings, and relative staging SHALL all be malformed and fail identically

#### Scenario: Per-spawn staging comes from the script's own session argument

- **GIVEN** per-spawn mode
- **WHEN** a script resolves its staging directory
- **THEN** it SHALL use `{cwd}/tmp/{sessionId}` from the script's own `--session-id` argument
- **AND** a session without an id SHALL fall back to `{workspace}/tmp`

### Requirement: Invalid Payload Invocations Are Rejected Before Side Effects

An invalid payload invocation SHALL exit non-zero with a structured error and SHALL NOT call the Skill API: a legacy free-text flag in either form, a missing payload-file flag, an absent or unreadable file, or a path outside the session staging directory (a prefix sibling, a symlink whose real path escapes it, a workspace-root file, a home-anchored or absolute path, or another session's staging directory).

#### Scenario: Legacy free-text flag is rejected before anything else

- **GIVEN** a skill script invoked with a legacy free-text flag in either `--flag value` or `--flag=value` form
- **WHEN** the script parses its argument list
- **THEN** it SHALL reject the invocation before doing anything else
- **AND** it SHALL NOT call the Skill API

#### Scenario: Workspace-root, home-anchored and absolute payload paths rejected

- **GIVEN** an agent workspace whose staging directory is `{workspace}/tmp/sess_own` and whose root contains `memory.private.jsonl`, and an agent runtime home directory `$HOME`
- **WHEN** a script is invoked with `--message-file memory.private.jsonl`, `--message-file {workspace}/memory.private.jsonl`, `--message-file ~/.git-credentials`, `--message-file $HOME/.env`, or `--message-file /etc/passwd`
- **THEN** the script SHALL reject the payload because the resolved path is outside the session staging directory
- **AND** it SHALL exit non-zero without calling the Skill API

#### Scenario: Another session's staging directory and prefix siblings rejected

- **GIVEN** a session `sess_own` whose staging directory is `{workspace}/tmp/sess_own`, a sibling session staging directory `{workspace}/tmp/sess_other`, and the prefix siblings `{base}-2` and `{base}2`
- **WHEN** a script invoked with `--session-id "sess_own"` receives `--message-file {workspace}/tmp/sess_other/reply.md`, `--message-file {workspace}/tmp/sess_own-2/reply.md`, or `--message-file {workspace}/tmp/sess_own2/reply.md`
- **THEN** the script SHALL reject the payload because the resolved path is not inside `{workspace}/tmp/sess_own`, using boundary-safe equal-or-separator-prefixed matching so `{base}-2` and `{base}2` are rejected

#### Scenario: Symlink escape rejected by the real-path re-check

- **GIVEN** a session staging directory `{workspace}/tmp/sess_own` containing a symlink `leak.md` pointing at `/etc/passwd` (or at a path outside the staging directory)
- **WHEN** a script is invoked with `--message-file {workspace}/tmp/sess_own/leak.md`
- **THEN** the script SHALL resolve the real path (`realpath`) and reject the payload because the real path escapes the staging directory
- **AND** it SHALL NOT call the Skill API

#### Scenario: Missing flag, absent file and unreadable file rejected

- **GIVEN** a script invocation that provides neither the legacy flag nor a payload-file flag, or a payload-file flag pointing at a path where no readable file exists
- **WHEN** the script parses its arguments or reads the payload
- **THEN** it SHALL exit non-zero with a structured error naming the required payload-file flag or the missing file
- **AND** it SHALL NOT call the Skill API

### Requirement: Legacy Token-Path Compatibility For Existing Callers

A payload path or structured file-tool path that still carries the `$TMPDIR`/`$SESSION_ID` shell tokens SHALL keep resolving to the same staging directory it resolves to today; the shared payload helper's token/pointer/path resolution behavior SHALL be unchanged by the instruction-surface switch, and this compatibility SHALL be covered by tests.

#### Scenario: Legacy token paths keep their current resolution

- **GIVEN** a per-spawn session whose shell expanded `--message-file "$TMPDIR/$SESSION_ID/reply.md"` to `{workspace}/tmp/sess_own/reply.md` before the script ran
- **WHEN** `send-reply` is invoked with that expanded path
- **THEN** the script SHALL resolve and read it exactly as before this change
- **AND** a payload helper invoked with a raw (unexpanded) `$TMPDIR`/`$SESSION_ID` token path SHALL retain its current documented resolution behavior
- **AND** this compatibility SHALL be covered by tests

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

### Requirement: Outbound Lint Environment Override

`AGENT_OUTBOUND_LINT_CHECKS` SHALL map to `skills.outboundLint.checks`. Invalid JSON or a non-array other than `null` SHALL fail startup with `ConfigError` code `CONFIG_INVALID` naming the variable, never silently disabling linting. `[]` and `null` SHALL reach existing validation. Parsed arrays SHALL be validated like YAML values, in order, without probing executables; a malformed parent section SHALL never let the override be silently discarded.

#### Scenario: Valid JSON array is applied

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds `["/opt/a/lint.sh","/opt/b/convert.py"]`
- **WHEN** the configuration is loaded
- **THEN** `skills.outboundLint.checks` SHALL equal that array in order
- **AND** startup SHALL NOT check that either path exists or is executable

#### Scenario: Environment value overrides YAML

- **GIVEN** YAML sets `skills.outboundLint.checks` to one list and `AGENT_OUTBOUND_LINT_CHECKS` holds a different JSON array
- **WHEN** the configuration is loaded
- **THEN** `skills.outboundLint.checks` SHALL be the environment array, in its given order

#### Scenario: Malformed JSON fails startup visibly

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds `[not json`
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** its message and field context SHALL name `AGENT_OUTBOUND_LINT_CHECKS`
- **AND** the load SHALL NOT continue with linting disabled

#### Scenario: Non-array JSON fails startup visibly

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds a JSON object, string, number, or boolean
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** its message and field context SHALL name `AGENT_OUTBOUND_LINT_CHECKS`

#### Scenario: Empty array and null keep YAML-shaped validation errors

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds `[]` or `null`
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** the field context SHALL be `skills.outboundLint.checks`

#### Scenario: Non-mapping skills parent fails visibly

- **GIVEN** YAML sets `skills` to a scalar or an array and `AGENT_OUTBOUND_LINT_CHECKS` holds a valid JSON array
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** the field context SHALL name `AGENT_OUTBOUND_LINT_CHECKS`

#### Scenario: Malformed outboundLint section is not repaired

- **GIVEN** YAML sets `skills.outboundLint` to `null`, a scalar, or an array and `AGENT_OUTBOUND_LINT_CHECKS` holds a valid JSON array
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** the field context SHALL be `skills.outboundLint`
- **AND** the environment override SHALL NOT replace the malformed section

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

### Requirement: Outbound Lint Override Rollout

When the effective outbound-lint override is non-empty, the Deployment pod template SHALL carry a checksum annotation derived from that effective value. The annotation SHALL be absent when no override is emitted. Enabling, changing, or clearing the override SHALL change or remove the annotation so the Deployment rolls.

#### Scenario: Override adds a content-sensitive annotation

- **GIVEN** two renders that differ only in the effective outbound-lint override
- **WHEN** their Deployment pod templates are compared
- **THEN** the checksum annotation values SHALL differ
- **AND** identical override values SHALL produce identical annotation values

#### Scenario: No override leaves the pod template untouched

- **GIVEN** neither `outboundLintChecks` nor `env.AGENT_OUTBOUND_LINT_CHECKS` is set
- **THEN** the Deployment pod template SHALL carry no outbound-lint annotation

#### Scenario: Clearing the override removes the annotation

- **GIVEN** a render with `outboundLintChecks` set and a render with it empty
- **WHEN** their Deployment pod templates are compared
- **THEN** the second SHALL carry no outbound-lint annotation
- **AND** the change SHALL roll the Deployment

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
