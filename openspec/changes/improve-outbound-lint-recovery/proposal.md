# Proposal

## Why

The stock outbound lint example treats review-only Traditional Chinese findings as delivery failures. A genuine blocker can also be buried in the tool result, and a successful reaction can suppress the existing corrective turn even though the intended text reply was rejected before delivery.

## What Changes

- Publish an opt-in, AIr-Friends-owned adapter for the bundled Traditional Chinese converter. Accept clean and review-only results, reject must-fix findings, and distinguish checker failure from a rejection. Generic checkers keep their current nonzero-exit behavior.
- Put a bounded blocking finding near the start of the existing typed rejection result. Verify the finding reaches the model through pinned OMP `execute`, and retain metadata-only ACP lint failure logs.
- Make `react-message --help` work without session identity. Clarify in the reply prompt and skill instructions that optional reaction discovery must not delay text delivery. The prompt and skill wording receive human review, as described in the design's Prompt Guidance Review.
- Use the owning Discord or Misskey session's confirmed receipts and trusted pre-delivery `send-reply` lint rejection to keep the existing bounded missing-response recovery available when only its reaction was delivered and no text dispatch has started. Intentional reaction-only responses still count.
- Replace the stock configuration examples that point directly at the raw converter. The configured checker list remains an ordered array of absolute paths and stays disabled by default.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `skills-and-reply`: Checker verdicts, diagnostic prioritization, local reaction help, and the narrow exception to response-based retry suppression.
- `acp-integration`: The existing same-session corrective prompt uses the response-accounting decision from `skills-and-reply`, including the lint-rejection case.

## Impact

The lint runner, stock packaging and configuration examples, the Skill API and session orchestrator, reaction tooling, and focused test fixtures change. This is one engineer-day of work. The archived outbound-lint change is already on the primary baseline; this proposal has no active change dependency or known code conflict.

## Non-goals

No changes to the three vendored checker skills or their upstream sources. No broad production logging or privacy overhaul, unrelated performance work, OMP runtime changes, new retry attempts, platform delivery-gate changes, or changes to email or crash-replay decisions.
