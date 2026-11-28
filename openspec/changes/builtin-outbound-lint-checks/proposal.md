# Proposal

## Why

Discord and Misskey delivery currently skips outbound lint unless an operator configures checkers. The three shipped writing checks should run by default without giving the daemon permission to execute copies from the agent's writable skill directory.

## What Changes

- For every covered delivery, run `writing-style-guideline`, `chinese-content-writing-guideline`, and `chinese-traditional-conversion` in that order. Let all three settle before starting any operator-supplied checker.
- Run the built-ins from a protected, release-matched installation. Ship it in the stock image and provide the same installation for native Linux deployments.
- **BREAKING**: Omission no longer disables lint. Helm, environment, and YAML select extras only. Existing entries for the shipped checkers at their documented paths are redundant and run only once, from the protected installation.
- Preserve delivery scope, staging, recovery, and the existing result format. Reject invalid UTF-8 before a checker can silently skip it. The converter checks without rewriting the draft.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `skills-and-reply`: Define the default pipeline, protected resolution, extras configuration, and stage ordering.
- `container-packaging`: Install and verify the protected copy of the built-in checkers.

## Impact

The change touches `AgentCore` composition, the outbound runner, container and native deployment provisioning, and operator configuration documentation. No API fields, Helm templates, agent skill discovery, or writing rules change. The design's **Operator documentation review** section names the human-reviewed documentation; automated acceptance verifies execution and packaging rather than prose.
