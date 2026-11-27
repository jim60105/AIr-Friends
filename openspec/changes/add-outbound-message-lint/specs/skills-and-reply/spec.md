# Spec Delta

## ADDED Requirements

### Requirement: Configurable Outbound Message Lint

The system SHALL use an optional operator-configured command to check normalized Discord and Misskey text before delivery through `send-reply`, `edit-reply`, and `send-file`.

#### Scenario: Command is omitted

- **WHEN** `skills.outboundLint.command` is omitted
- **THEN** existing delivery behavior SHALL proceed without linting

#### Scenario: Invalid command fails at startup

- **WHEN** `skills.outboundLint` is not a mapping, or its present `command` is not a nonempty YAML array of strings with a nonempty absolute executable path first, or an element contains a NUL
- **THEN** startup configuration validation SHALL fail

#### Scenario: Operator enables the checker

- **GIVEN** a valid configured command and an authorized covered invocation with a valid payload
- **WHEN** the text is ready for the platform adapter
- **THEN** the server SHALL execute the command directly without a shell, from a fixed daemon working directory and without inheriting service credentials or session tokens
- **AND** it SHALL preserve literal arguments, including empty arguments, independently of the message content
- **AND** it SHALL send the normalized text as UTF-8 over stdin and close stdin before delivery

#### Scenario: Authorization or validation fails

- **WHEN** an invocation fails the existing authorization or payload validation, including file-batch preflight or edit target validation
- **THEN** the checker SHALL NOT run

#### Scenario: File batch check precedes attachment I/O

- **WHEN** `send-file` has a nonempty normalized caption and passes preflight
- **THEN** the checker SHALL receive that caption once for the batch before any attachment bytes are read or any file is uploaded

#### Scenario: Draft passes

- **WHEN** the configured checker exits normally with status zero and input and output processing complete without error within five seconds
- **THEN** the covered skill SHALL continue normal delivery with the same text, irrespective of checker output

#### Scenario: Operation is outside lint scope

- **WHEN** an operation is Email, a reaction, a send outside the three covered skills, or a file send with an omitted or empty normalized caption
- **THEN** it SHALL proceed without linting

### Requirement: Outbound Lint Failure Feedback

The system SHALL block delivery and return a typed failure to the owning session when the configured checker rejects the draft or cannot complete the check.

#### Scenario: Checker rejects the draft

- **WHEN** the checker exits normally with a nonzero status and its output is drained within five seconds without a fatal I/O failure, even if the checker closed stdin early
- **THEN** the skill SHALL return `SKILL_OUTBOUND_LINT_REJECTED`, confirm no delivery, and include the exit status
- **AND** the runner SHALL drain both output streams and return at most 4 KiB of diagnostic text from stderr, falling back to stdout if stderr is empty
- **AND** the result SHALL indicate truncation if the selected stream exceeded the diagnostic limit
- **AND** a checker that emits no output SHALL still return the rejection code, exit status, and confirmation of non-delivery

#### Scenario: Checker cannot complete

- **WHEN** checker execution fails to start, terminates by signal, encounters an execution error such as premature stdin closure followed by status zero, or does not finish input, execution, and drain within the five-second deadline
- **THEN** the skill SHALL return `SKILL_OUTBOUND_LINT_UNAVAILABLE` and confirm no delivery
- **AND** it SHALL instruct the agent to report the unavailable checker rather than revise the draft blindly
- **AND** on timeout the runner SHALL terminate any still-running checker process and finish without waiting for further checker output
- **AND** the result SHALL omit any partial checker diagnostics

#### Scenario: Lint failure leaves delivery state unchanged

- **WHEN** the hook blocks a covered operation
- **THEN** the system SHALL perform no platform writes, including uploads, edits, or deletion of an existing message
- **AND** the original edit target, delivery anchors, and successful-delivery counts SHALL remain unchanged
- **AND** the lint runner SHALL NOT retry or deliver on its own

#### Scenario: Agent corrects a rejected draft

- **GIVEN** a content rejection and an active turn within the existing skill attempt limits
- **WHEN** the agent revises its staged text and invokes the same skill again with text that passes
- **THEN** normal delivery SHALL proceed without a successful-delivery slot having been consumed by the rejection

#### Scenario: Daemon does not record checker diagnostics

- **WHEN** the system returns checker diagnostics in a lint rejection result
- **THEN** the system SHALL return diagnostics only in the authenticated owning session's skill result
- **AND** daemon logs and audit entries for the checker, skill call, or a forwarded ACP tool result SHALL NOT copy those diagnostics
