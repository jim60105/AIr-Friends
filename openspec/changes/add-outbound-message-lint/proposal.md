# Proposal

## Why

Operators need a way to enforce their text lint rules before an AI reply is published. A pre-delivery check lets the agent revise rejected text before any platform write.

## What Changes

- Add an optional YAML command vector in `skills.outboundLint.command`. The operator installs and controls the checker.
- Check the normalized text of Discord and Misskey `send-reply`, `edit-reply`, and `send-file` before platform writes. A file batch without a nonempty normalized caption bypasses the check.
- Block delivery on checker rejection or failure. Return bounded rejection diagnostics to the owning session. Daemon logging and audit of the checker, skill call, and forwarded tool result exclude those diagnostics. A content rejection leaves the agent free to revise its draft within the existing turn limits.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `skills-and-reply`: Add optional pre-delivery linting and define its rejection and retry behavior.

## Impact

This changes skill handlers, startup validation, failed tool logging where ACP repeats a lint result, and operator and skill documentation. No checker is bundled. Email, reactions, attachment contents, and sends outside the covered skills are unchanged.

The [reviewed design document](../../../docs/superpowers/specs/2026-11-27-outbound-message-lint-design.md) is the human-reviewed reference for scope and the operator and agent guidance. Tests cover the delivery and failure contracts independently of the guidance wording.
