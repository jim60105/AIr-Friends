# Proposal

## Why

Restore ready-to-paste custom emoji in agent replies. The current catalog starts with a reaction key and asks the agent to reconstruct Discord message markup, which makes the inline value harder to copy and leaves two uses for one visible key.

In the supplied CLEF, 3 of 9 reaction invocations used bare names; one explicitly misread the first value. The capture contains no outgoing message payload or measured inline usage rate. Any causal connection between the catalog format and those outcomes is an inference.

## What Changes

- Show exact text first, including static and animated Discord markup. Add a final ` | react: ` field where values differ or reaction restrictions apply. Keep a lone value for unrestricted shared values, such as Misskey `:name:`.
- Teach reply agents to paste the inline value and update reaction recipes to use the separate value when present. Reactions remain optional.
- Preserve grouping, cap and budget admission policy. Longer rows can admit fewer entries at the same tight budget. Leave delivery and platform restrictions unchanged.
- Use the human-reviewed checklist in `design.md` to assess prompt and recipe clarity. Automated checks cover fixture behavior and recipe argument handling rather than prose wording.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `context-assembly`: Render literal inline values with a separate reaction field where needed.
- `skills-and-reply`: Update reaction recipe arguments to follow the text-first catalog.

## Impact

The change affects the shared emoji formatter, reply prompt, reaction skill documentation, focused tests, and the unreleased changelog. No adapter, tool interface, delivery-path, or configuration change is needed. Scope is one engineer-day using the existing patch as implementation input.
