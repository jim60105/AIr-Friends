# Proposal

## Why

Operators want their own text checkers to review outbound AI text before it is published. The daemon currently accepts whatever text the agent posts, so a checker can only run after delivery, when a rejection is useless. Checking the agent's already-staged payload file before the platform write lets the agent fix the exact bytes it wrote and retry in the same turn.

## What Changes

- Add `skills.outboundLint.checks`, an ordered YAML-only array of absolute checker paths. Omission disables the feature. No wrapper script, no argv in config, no per-entry options, no environment variable.
- `send-reply`, `edit-reply`, and `send-file` captions on Discord and Misskey check the agent's staged payload file (`messageFilePath` / `captionFilePath`) before any platform mutation. Text-only API callers fall back to a private temporary file.
- Run every configured checker concurrently without a shell, with an empty environment, and one 5,000 ms deadline. Delivery proceeds only when all checks exit 0. Rejections return bounded, labelled diagnostics; execution failures return a typed unavailable result.
- Keep delivery accounting, one-success gates, deduplication, audit projections, and Email privacy unchanged. Project failed lint tool updates in ACP to metadata-only ERROR entries; never copy checker text into daemon logs or audit entries.
- Document the operator interface and carry the agent recovery guidance into the three covered `SKILL.md` files.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `skills-and-reply`: Add optional pre-delivery linting over the staged payload file and define its payload-source, rejection, unavailability, and privacy contracts.

## Impact

Skill handlers, the three skill CLI scripts and their shared payload helper, startup configuration validation, ACP failed-update logging, and operator/skill documentation. No checker is bundled and no package dependency is added. Reactions, attachment contents, Email, and sends outside the three covered skills are unchanged.

The [reviewed design document](../../../docs/superpowers/specs/2026-11-27-outbound-message-lint-design.md) is the human-reviewed reference for the operator interface, the checker behavior rationale, and the agent recovery guidance. Its tone, clarity, and fidelity to operator intent are human-reviewed; tests do not assert its wording.
