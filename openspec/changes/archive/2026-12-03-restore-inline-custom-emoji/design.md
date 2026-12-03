# Design

## Context

`src/core/context-assembler.ts` already shares `formatEmojiRow` and `EMOJI_LEGEND` across budgeted reply context and `ContextAssembler.formatEmojiSection` for spontaneous generation. `PlatformEmoji` already supplies `useInText` and `useAsReaction`. The current formatter infers Discord wrappers from reaction keys and replaces animated markup with a marker.

## Goals / Non-Goals

Use the adapter values literally so the catalog works without platform-specific reconstruction. Change only the row formatter and shared legend in production TypeScript. Leave the adapter values, restriction enforcement, reaction eligibility, session orchestration, text transforms, and outbound delivery unchanged. No legacy row format or migration is needed.

## Decisions

In `formatEmojiRow`, return `useInText` alone for unrestricted equal values. Otherwise return `${useInText} | react: ${useAsReaction}` and append the existing applicable restriction suffix to the reaction field. Keep whitespace in literal text and interpret the final separator as the field boundary. Remove `DISCORD_REACTION_KEY` and `(animated)` reconstruction. The existing adapter outputs use the separator-free reaction formats `name:id` and `:name:`. Do not introduce an escaping protocol for new adapter formats.

Keep existing group order and membership, ungrouped presentation, duplicate names, 50-entry cap, and reply/lurk admission order. Charge the actual rendered legend and rows through the existing estimator and keep section/group overhead atomic with the first row it supports. Spontaneous rendering shares the formatter and cap without a reply budget and still prohibits reactions.

### Human review checklist

Review `EMOJI_LEGEND`, the platform-conditional cue in `prompts/system_reply.md`, and `skills/react-message/SKILL.md` together. The legend should explain that listed custom emoji can be copied inline, Unicode needs no listing, and splitting on the final ` | react: ` separates exact text from the reaction value without its note. A lone value is shared. Qualify the legend's `--emoji` guidance with “If reacting is available” so it does not invite reactions in a spontaneous prompt. The Discord and Misskey reply cue should invite inline use when it fits, outside code formatting, and distinguish reactions as separate actions. Check that the skill still describes optional use at most once, retains the restriction warning, and directs the agent to skip reaction discovery rather than delay an intended reply. Check the static, animated, Misskey and Unicode examples for clarity without pinning prose in tests.

## Risks / Trade-offs

Discord rows repeat the key as part of both values. A tight budget can admit fewer rows than before; this is an expected consequence of charging the actual string. The staged reply regression must compare the outgoing adapter payload to an explicit expected value so a sanitizer that removes Discord markup cannot pass by producing the same output in test setup. A passing test proves preservation at the adapter boundary, not live Discord rendering or agent adoption.

The implementation input is immutable commit `936b75eaab1e570444e0fe74d729e0ebd3bc41f9`. Take only the authorized path diff from its first parent during a later apply. Its direct main-spec edits are planning reference only. Normal archive syncs the deltas.
