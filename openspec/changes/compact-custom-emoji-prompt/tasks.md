# Tasks

## 1. Replace the shared catalog renderer

- [ ] 1.1 In `src/core/context-assembler.ts`, change only `ContextAssembler.formatEmojiSectionWithBudget()` and any private row helper it uses. Apply the equality, exact Discord wrapper and explicit override rules in [design.md](design.md), then append the applicable restriction flags. Defer each group's heading and separator until its first complete row is admitted. Charge all emitted fragments through `estimateTokens()`, preserve grouping and cap the emitted rows at 50. Keep `formatContext()`, `formatEmojiSection()` and the spontaneous binding unchanged. In `tests/core/context-assembler.test.ts`, update the `formatEmojiSection` grouping and restriction cases. Verify exact generated lines against synthetic inputs for static and animated Discord, shared Misskey, arbitrary overrides, a mismatched Discord wrapper and an exact wrapper around an invalid Discord key. Use fixture names/animation flags that disagree with supplied wrappers or keys, plus IDs above `Number.MAX_SAFE_INTEGER`, to catch reconstruction and numeric conversion. Verify duplicate names with distinct IDs, first-seen groups, source order within each group, a sole uncategorized group, separate sensitivity and role flags, both flags, and no flag for `localOnly` or an empty role list alone.
- [ ] 1.2 In the same test file, replace the weak `formatContext includes emoji section in token budget` assertion with boundary checks through public `formatContext()`. Allow `withTestContextAssembler` to take a test-only `tokenLimit` override. Build a trigger-only no-emoji context and use its formatted system/trigger estimate as the baseline for the catalog budget. Derive the first-row admission charge from the actual fixed prefix, group prefix plus complete row and trailing newline using the project estimator; at that charge the row appears, and one token below it the entire section is absent. Include an explicit override and restrictions in a boundary row. Check empty input, a rejected group with no orphan heading, a separate later group that still fits, and unchanged conversation admission when a large catalog is present. Verify a synthetic catalog of 51 or more entries emits the first 50 eligible rows, not the 51st. For equivalent synthetic Discord and Misskey catalogs (for example 20 rows each, with static and animated Discord wrappers), compare the full compact estimate against the test-local legacy `<e><t>…</t><r>…</r></e>` rows for the same entries and grouping. Require a lower estimate even without the old legend in the baseline. Report this only as an estimate. Both 1.1 and 1.2 pass with:

  ```sh
  bun --no-env-file test --isolate tests/core/context-assembler.test.ts
  ```

## 2. Update the reaction recipe and release note

- [ ] 2.1 After the compact rows are in place, update Critical Rule 5, `--emoji` and the custom examples in `skills/react-message/SKILL.md`. Show compact static Discord, animated Discord and Misskey rows with the corresponding literal `--emoji` arguments. Preserve Unicode, optional once-only use, no delay for discovery, the restriction warning, and the trusted script root and session-ID recipe. Update the existing reaction recipe case in `tests/skills/skill-docs-token-gate.test.ts`. Keep the real `discordEmojiFixture()` and `misskeyEmojiFixture()` transformations and compare their emitted first values with `useAsReaction` and `parseReactMessageArgs()` output. Replace assertions on old XML, sample IDs in the checked-in document and prose substrings with checks of actual executable `--emoji` arguments in the fenced recipe examples. Reuse `fencedCodeLines()` and check the literal argument forms; sample values and sentence wording may change. Leave unrelated skill gates in place. Add a compact-catalog note to `CHANGELOG.md` under `[Unreleased]` / `Changed`; the skill document is the affected recipe documentation. Expect the focused recipe gate to pass:

  ```sh
  bun --no-env-file test --isolate tests/skills/skill-docs-token-gate.test.ts -t 'reaction recipe'
  ```

## 3. Verify actual spontaneous output

- [ ] 3.1 In `tests/core/session-orchestrator.test.ts`, add `SessionOrchestrator - spontaneous custom emoji catalog renders in the bundled prompt`. Use `createTestableOrchestrator`, a mock adapter supplying `fetchEmojis()` and `processSpontaneousPost()`. Point `config.agent.systemPromptPath` at the bundled `prompts/system_reply.md` using a path resolved from `import.meta.url`, so the orchestrator resolves the real sibling `system_spontaneous.md` and its includes. Enable dry-run with a temporary output directory and no mock reply. Read the emitted `spontaneous_*.md` and assert it contains the compact fragment and fixture values, including an animated or overridden row, then use a separate output directory for an empty-catalog case and assert the catalog is absent. Stop the `SessionRegistry` and clean up in `finally`. Do not edit the Vento template or repeat the format/budget matrix here. Expect the focused regression to pass:

  ```sh
  bun --no-env-file test --isolate tests/core/session-orchestrator.test.ts -t 'spontaneous custom emoji catalog'
  ```

- [ ] 3.2 With steps 1–3.1 complete, follow [Prompt Copy Review](design.md#prompt-copy-review). Record the human review of the two delivered prompts and the recipe separately from the runnable checks.
