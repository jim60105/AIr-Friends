# Proposal

## Why

The custom emoji catalog repeats the adapter's reaction value inside the text markup for Discord and repeats the entire value for Misskey. A compact catalog leaves more of the reply prompt's remaining budget for useful entries and reduces the catalog text sent in spontaneous prompts.

## What Changes

- Render one plain line per custom emoji with the exact reaction value first. A shared legend explains how to recover the text value, including an explicit override when needed.
- Retain category and entry order, reaction restriction notes, the 50-entry cap and the current budget priority. Omit empty category headings and omit the section when no row is admitted.
- Update the `react-message` skill's examples to copy the first value verbatim, leaving reaction delivery and authorization unchanged.
- Review the shared legend and skill recipes by hand using the **Prompt Copy Review** section in [design.md](design.md). Automated checks cover rendered values and budget behavior.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `context-assembly`: Define compact custom emoji rows for replies, lurk replies and spontaneous posts while preserving `Token Budget Allocation`.
- `skills-and-reply`: Replace the recipe's `<r>` reference with literal first-value copying while retaining the existing platform reaction contract.

## Impact

The change affects the context assembler, the bundled `react-message` instructions and focused tests. The spontaneous template continues to receive a rendered section or an empty string as `availableEmojis`. Fetching, aggregate spontaneous estimates, CLI flags, adapters, session capabilities, configuration and data contracts are unchanged. This is one engineer-day of implementation and focused verification.
