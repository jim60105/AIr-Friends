# Design

## Context

`ContextAssembler.formatContext()` gives `formatEmojiSectionWithBudget()` the budget left after mandatory sections and conversation. `ContextAssembler.formatEmojiSection()` calls the same formatter with `Infinity`. `SessionOrchestrator.buildSpontaneousPromptFromTemplate()` passes that capped, rendered section, or `""`, as `availableEmojis` to the existing conditional in `prompts/system_spontaneous.md`.

`DiscordAdapter.fetchEmojis()` supplies `name:id` for both static and animated reactions, with `<:name:id>` or `<a:name:id>` for text. `MisskeyAdapter.fetchEmojis()` supplies `:name:` for both. The archived `clarify-platform-skill-recipes` change established literal forwarding of `useAsReaction`; only the place from which the recipe copies it changes here.

## Goals / Non-Goals

Keep one formatter and one legend for both prompt paths. Make the existing emoji budget apply to what that formatter actually emits.

Keep the formatter entry point, context data, and all callers unchanged. Do not modify fetch policies, `calculateTokenEstimate()`, the spontaneous aggregate estimate, prompt templates, `PlatformEmoji`, adapters, CLI parsing, reaction dispatch, session access, configuration, persisted data, or conversation admission. There is no compatibility mode.

## Decisions

### Render the reaction value followed by optional annotations

In `src/core/context-assembler.ts`, implement the row selection inside `formatEmojiSectionWithBudget()` or a private module-local helper. Use this order, with `R = emoji.useAsReaction` and `T = emoji.useInText`:

1. Compare `T === R` first. Emit `R` for a shared value such as `:wave:`. If an equal pair has a Discord-shaped `R`, use the existing explicit override form `R | text: T` to disambiguate it from a static wrapper. The current adapters do not produce that pair.
2. For a whole Discord-shaped key (ASCII letters, digits or underscores, a colon, then one or more decimal digits), compare `T` to `<:${R}>` and `<a:${R}>` literally. Emit `R` for the first match and `R (animated)` for the second. Use the wrapper match rather than `emoji.name`, `platformId` or `animated` to decide the output. Keep IDs as strings.
3. For every other unequal pair, emit `R | text: T`. Preserve both fields byte-for-byte, including an override with a nonmatching Discord wrapper or a wrapper whose reaction key has a different shape. The row format assumes a platform reaction token and a single-line text value. It adds no escaping protocol or adapter validation.

Put the restriction annotation after `R` and any `(animated)` marker, before ` | text: ` when present. Include `sensitive` only for `isSensitive` and `role-restricted` only for a nonempty `roleIdsThatCanBeUsedThisEmojiAsReaction`. Emit no restriction annotation for `localOnly` or an empty role array alone. Keep flags in that order. Everything after ` | text: ` is literal text, including an annotation-looking suffix. Example rows:

```text
catawe:876320271831793744
wave_anim:223456789012345678 (animated)
:wave:
wave:876320271831793744 (reaction restricted: sensitive, role-restricted) | text: <:other_wave:223456789012345678>
```

This keeps the recipe's copy operation as it was before: the adapter owns the argument. Deriving the reaction argument from text markup would make that recipe depend on reversing a presentation format.

### Admit only complete rows

Retain the existing `Map` grouping by `emoji.category ?? "Uncategorized"`, in first-seen category order and source order within each group. Do not sort or deduplicate names. Suppress `### Uncategorized` only when that group is the sole input group, even if budget later removes every named group.

Estimate the fixed prefix (`## Available Custom Emojis` and the shared legend) and fixed trailing newline once with `estimateTokens()`. For each group, hold its blank-line separator and optional heading until the first complete row fits. Estimate that first row with its group prefix; estimate later rows with their leading newline. Append only admitted fragments and join once. Use the same fragments for estimation and emission. Separate estimates round up, so the sum can be conservative without rescanning accepted rows. If a row does not fit, end that group's scan and try the next group with the unchanged remaining budget. Stop after 50 admitted rows across all groups. Return `""` for empty input or when no row was admitted; emit no heading for a group that contributed no rows.

Keep `formatContext()` and the spontaneous call site as they are. An unbudgeted spontaneous call still uses the 50-row cap and no reply-budget cutoff. The one-line estimate is admission accounting; it does not replace the unrelated assembly-time aggregate estimates.

### Align the skill examples with the catalog

In `skills/react-message/SKILL.md`, update Critical Rule 5, the `--emoji` explanation and the Discord and Misskey custom examples. Pair each custom command with its example row in the same fence. Use the first value from the example row as the argument. Omit `(animated)`, `| text: …` and restriction notes from `--emoji`. Preserve the distinction between Discord `name:id` and Misskey `:name:`. Keep the Unicode character example and the existing guidance on optional use, at most one reaction, no delay for discovery and platform restrictions. Keep script and session placeholders unchanged. A restricted emoji may be rejected or stored differently; an exact value does not change platform policy.

### Prompt Copy Review

This review is human-only. Read the rendered legend in one reply and one spontaneous prompt alongside the rendered examples in `skills/react-message/SKILL.md`. Check that the first value is identified as the reaction argument wherever reacting is available. The spontaneous template already says there is no message to react to; the legend must be conditional and must not imply permission to react there. Check that the legend tells the reader to use only listed custom emoji and makes clear that Unicode emoji need no list entry. For text, use an explicit `| text:` value when present; otherwise reuse `:name:` verbatim or wrap `name:id` as `<:name:id>` or `<a:name:id>` according to `(animated)`. Other unannotated shared values are also literal text.

Starting legend, to review in context:

> Pick only listed custom emoji. Unicode emoji need no entry. If reacting is available, copy the first value verbatim to `react-message --emoji`, without annotations. In text, copy everything after `| text:` when present. Otherwise reuse `:name:` as-is or wrap `name:id` as `<:name:id>` (`<a:name:id>` if marked `(animated)`). Use other shared values as-is.

Check that the examples label the platforms accurately and omit annotations from commands. Read the restriction and no-discovery-delay advice in place. The review does not judge model compliance or live platform delivery, and automated tests should not freeze this prose.

## Risks / Trade-offs

- Summing per-fragment ceilings can leave room that an exact section-wide scan would have used. It prevents undercharging without doing work proportional to the accepted text for every candidate.
- Short catalogs have a fixed legend cost. Compare equivalent representative catalogs with the project estimator; do not infer model tokenizer savings.

## Migration Plan

None. The new representation replaces the old one in the shared formatter and its skill instructions together. A rollback restores both together; stored data and configuration are unaffected.
