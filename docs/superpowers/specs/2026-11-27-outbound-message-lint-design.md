# Outbound Message Lint

## Configuration

`skills.outboundLint.command` is an optional YAML array of strings. Its first element is a nonempty absolute executable path; subsequent elements are literal arguments, including empty arguments. Omission disables linting. Invalid configuration fails at startup. The operator installs and controls the executable and its dependencies.

## Delivery boundary

The server injects one shared lint runner into the reply and file handlers. It checks the formatted Discord and Misskey text passed to the adapter by `send-reply`, `edit-reply`, and `send-file`. It runs after existing authorization and payload validation, after text normalization, and before platform mutations. For file batches, it runs before reading attachment bytes or uploading any file. An omitted or empty normalized caption does not require checking. Email, reactions, attachment bytes, and sends outside these skills are unchanged.

The runner executes the configured argument vector directly without a shell. It sends UTF-8 text through stdin and closes stdin; stdout never replaces message content. It uses a fixed daemon working directory rather than an agent-controlled workspace, and a minimal environment that does not inherit service credentials or session tokens. Operators must treat the executable as trusted server-side code and configure it to treat stdin as data.

## Failure and retry

Exit status zero permits delivery. A nonzero exit blocks it and returns `SKILL_OUTBOUND_LINT_REJECTED` with the exit code and up to 4 KiB of diagnostic text, preferring stderr and falling back to stdout. The runner drains both streams while bounding capture and indicates truncation. If neither stream supplies diagnostics, the skill still reports the exit code and confirmed non-delivery.

After five seconds the runner terminates the command and reports `SKILL_OUTBOUND_LINT_UNAVAILABLE`. Launch, signal, or other execution failures use the same code. They block delivery and tell the agent to report an unavailable checker rather than revise the draft blindly. Raw diagnostics stay in the skill response to the owning session and are excluded from logs and audit entries.

A rejection leaves the original edit target and delivery anchors unchanged. It neither records delivery nor consumes a successful-delivery slot. Existing attempt limits remain in force. For a content rejection the agent may revise the staged draft and call the same skill again in the current turn. The runner does not retry or send on its own.

## Verification

Exercise configuration validation and the disabled path. Verify the runner's literal arguments, UTF-8 input, exit handling, timeout, diagnostic limit, and isolation from inherited secrets. For each covered skill, assert that rejection leaves platform writes at zero and that a corrected call can succeed. Cover skipped captionless batches and Email, preservation of edit targets and reply quota, and absence of raw diagnostics in audit and log output.
