# Proposal

## Why

A blocking outbound lint finding can be buried in the tool result. A successful reaction can also suppress the existing corrective turn even though the intended text reply was rejected before delivery.

## What Changes

- Put recognized blocking findings near the start of the existing bounded, typed rejection result, independent of checker identity. Verify the finding reaches the model through pinned OMP `execute`, and retain metadata-only ACP lint failure logs.
- Make `react-message --help` work without session identity. Sending a reaction still requires an authenticated session. Clarify in the reply prompt and skill instructions that optional reaction discovery must not delay text delivery. The prompt and skill wording receive human review, as described in the design's Prompt Guidance Review.
- Use the owning Discord or Misskey session's confirmed receipts and trusted pre-delivery `send-reply` lint rejection to keep the existing bounded missing-response recovery available when only its reaction was delivered and no text dispatch has started. Intentional reaction-only responses still count.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `skills-and-reply`: Diagnostic prioritization, local reaction help, and the narrow exception to response-based retry suppression.
- `acp-integration`: The existing same-session corrective prompt uses the response-accounting decision from `skills-and-reply`, including the lint-rejection case.

## Impact

The lint runner's diagnostic formatting, the Skill API and session orchestrator, reaction tooling, and focused test fixtures change. This fits within one engineer-day. The archived outbound-lint change is already on the primary baseline; this proposal has no active change dependency or known code conflict.

## Non-goals

No checker, packaging, or configuration changes. Checker exit status and execution failure keep their existing meanings regardless of output. No broad logging or privacy overhaul, unrelated performance work, OMP runtime changes, new retry attempts, platform delivery-gate changes, or changes to email or crash-replay decisions.
