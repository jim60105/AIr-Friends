# Tasks

## 1. Replace the shared catalog renderer

- [x] 1.1 In `src/core/context-assembler.ts`, change only `ContextAssembler.formatEmojiSectionWithBudget()` and any private row helper it uses. Keep `## Available Custom Emojis` and the shared legend. Apply the equality, exact Discord wrapper and explicit override rules in [design.md](design.md). Put restrictions in the reaction part of the row, before any literal override. Defer each group's heading and separator until its first complete row is admitted. Charge all emitted fragments through `estimateTokens()` and cap emitted rows at 50. Keep `formatContext()`, `formatEmojiSection()` and the spontaneous binding unchanged.
  - In `tests/core/context-assembler.test.ts`, update the `formatEmojiSection` grouping and restriction cases. Verify exact generated lines for static and animated Discord, shared Misskey, arbitrary overrides, equality on a Discord-shaped key, a mismatched Discord wrapper and an exact wrapper around an invalid Discord key. Use fixture names/animation flags that disagree with supplied wrappers or keys, plus IDs above `Number.MAX_SAFE_INTEGER`. Verify duplicate names with distinct IDs, first-seen groups, source order within groups and sole uncategorized heading suppression.
  - Verify sensitivity alone, role limits alone, both flags, and neither `localOnly` nor an empty role list alone as a restriction. Use a paired override fixture with the same reaction value: unrestricted text `hello (reaction restricted: sensitive)` versus sensitive text `hello`. They must render distinctly with both text values intact.
- [x] 1.2 In the same test file, replace the weak `formatContext includes emoji section in token budget` assertion with boundary checks through public `formatContext()`. Add a test-only `tokenLimit` override to `withTestContextAssembler`. Build a trigger-only no-emoji context and use its formatted system/trigger estimate as the baseline.
  - Derive fragment charges from the actual prefix, group prefix plus first row, later row plus newline, and trailing newline using the project estimator. At the first row's charge it is admitted; one token below it the section is absent. Include an explicit override and restriction flags in a boundary row. Repeat the exact and one-below check for a subsequent row in the same group and for a row starting another group; the emitted section's estimate must stay within the available catalog budget. Check empty input, a rejected group with no orphan heading, a later group that still fits and unchanged conversation admission with a large catalog.
  - Verify that 51 or more synthetic entries emit the first 50 eligible rows. For equivalent synthetic Discord and Misskey catalogs (for example 20 rows each, with static and animated Discord wrappers), compare the full compact estimate against the test-local legacy `<e><t>…</t><r>…</r></e>` rows for the same entries and grouping. Require a lower estimate even without the old legend in the baseline. Report this only as an estimate. Both 1.1 and 1.2 pass with:

  ```sh
  bun --no-env-file test --isolate tests/core/context-assembler.test.ts
  ```

## 2. Update the reaction recipe and release note

- [x] 2.1 After the compact rows are in place, update Critical Rule 5, `--emoji` and the custom examples in `skills/react-message/SKILL.md`. Put each static Discord, animated Discord and Misskey example row and corresponding `--emoji` command in its own fence. Preserve Unicode, optional once-only use, no delay for discovery, the restriction warning, and the trusted script root and session-ID recipe.
  - Update the existing reaction recipe case in `tests/skills/skill-docs-token-gate.test.ts`. Keep `discordEmojiFixture()` and `misskeyEmojiFixture()` and compare the real adapter values with the first value emitted by the formatter and `parseReactMessageArgs()` output. For the documented commands, retain row comments when extracting the fenced custom examples (`fencedCodeLines()` currently drops them). Parse each command's actual `--emoji` argument and match it byte-for-byte with its adjacent sample row's first value. Check direct Unicode argument usage from the Unicode example. Do not hard-code document sample IDs or assert prose phrases; leave unrelated skill gates in place.
  - Add a compact-catalog note to `CHANGELOG.md` under `[Unreleased]` / `Changed`; the skill document is the affected recipe documentation. Expect the focused recipe gate to pass:

  ```sh
  bun --no-env-file test --isolate tests/skills/skill-docs-token-gate.test.ts -t 'reaction recipe'
  ```

## 3. Verify actual spontaneous output

- [x] 3.1 In `tests/core/session-orchestrator.test.ts`, add `SessionOrchestrator - spontaneous custom emoji catalog renders in the bundled prompt`. Use `createTestableOrchestrator`, a mock adapter supplying `fetchEmojis()` and `processSpontaneousPost()`. Point `config.agent.systemPromptPath` at the bundled `prompts/system_reply.md` using a path resolved from `import.meta.url`, so the orchestrator resolves the real sibling `system_spontaneous.md` and its includes. Enable dry-run with a temporary output directory and no mock reply. Read the emitted `spontaneous_*.md` and assert it contains the compact fragment and fixture values, including an animated or overridden row, then use a separate output directory for an empty-catalog case and assert the catalog is absent. Stop the `SessionRegistry` and clean up in `finally`. Do not edit the Vento template or repeat the format/budget matrix here. Expect the focused regression to pass:

  ```sh
  bun --no-env-file test --isolate tests/core/session-orchestrator.test.ts -t 'spontaneous custom emoji catalog'
  ```

- [x] 3.2 With steps 1–3.1 complete, follow [Prompt Copy Review](design.md#prompt-copy-review). Record the human review of the two delivered prompts and the recipe separately from the runnable checks.
