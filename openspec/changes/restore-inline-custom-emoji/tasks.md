# Tasks

## 1. Reuse the scoped implementation patch

- [ ] 1.1 In the authorized apply checkout, run the path-allowlisted patch below. If `git apply --check` fails, no hunks have landed. Apply every clean hunk from the allowlisted patch and manually port each conflicting hunk against the current files. Compare the result with the full allowlisted patch so one conflict cannot silently omit other changes. Never restore entire files over unrelated work. Keep the stash and both main specs untouched.

```sh
source_commit=936b75eaab1e570444e0fe74d729e0ebd3bc41f9
patch_file=$(mktemp)
git diff --no-ext-diff --no-textconv --binary "$source_commit^1" "$source_commit" -- \
  CHANGELOG.md prompts/system_reply.md skills/react-message/SKILL.md \
  src/core/context-assembler.ts tests/core/context-assembler.test.ts \
  tests/core/session-orchestrator.test.ts tests/skills/reply-handler.test.ts \
  tests/skills/skill-docs-token-gate.test.ts > "$patch_file" &&
  git apply --check "$patch_file" && git apply "$patch_file"
```

Remove the temporary file after inspecting the command result. Expected scope is the eight listed files only.

- [ ] 1.2 Keep the changes to `formatEmojiRow` and `EMOJI_LEGEND` in `src/core/context-assembler.ts` within the design boundaries. Review the patched Discord/Misskey cue in `prompts/system_reply.md`, the `--emoji` instructions and examples in `skills/react-message/SKILL.md`, and the unreleased entry in `CHANGELOG.md` against the human checklist in `design.md`.

## 2. Finish consumer regressions

- [ ] 2.1 In `tests/core/context-assembler.test.ts`, retain exact rows for static and animated Discord markup, unrestricted Misskey, literal text with an internal separator or restriction-like suffix, and sensitivity/role restrictions. Keep the category, duplicate, cap, and empty-input checks. In the exact-budget test, use the actual rendered fragments for accounting and retain the exact-fit, one-token-short, new-category overhead, and later-smaller-group cases.
- [ ] 2.2 In the existing `tests/skills/skill-docs-token-gate.test.ts` reaction recipe test, keep real Discord and Misskey adapter fixtures and verify those rows independently of the shipped example values. Keep fenced-example extraction and `parseReactMessageArgs`, compare each custom command to the reaction field of its own row (or the lone value), and check the Unicode command accepts a literal Unicode emoji without a row. Remove fixed equality between documented IDs/rows and test fixtures; validate the platform forms and cover both Discord markup forms and shared Misskey without pinning example names, IDs, Unicode choices, or prose.
- [ ] 2.3 Keep the patched spontaneous bundled-prompt test in `tests/core/session-orchestrator.test.ts`: verify fixture rows reach the actual rendered prompt, capped output omits the next eligible fixture, and an empty catalog has no section. Keep the patched staged Discord regression in `tests/skills/reply-handler.test.ts`: the checker receives the staged input and the adapter receives explicit expected text with both markup forms intact after existing transforms. Do not edit session orchestration, reply handling, or the adapters to satisfy these checks.

## 3. Acceptance

- [ ] 3.1 From the apply checkout, run the focused Bun tests below. Expect every selected test to pass, including exact admission, spontaneous rendering, recipe argument validation, and staged Discord delivery.

```sh
bun test --timeout=120000 tests/core/context-assembler.test.ts \
  tests/core/session-orchestrator.test.ts tests/skills/reply-handler.test.ts \
  tests/skills/skill-docs-token-gate.test.ts \
  --test-name-pattern 'formatEmojiSection|compact emoji rows|spontaneous custom emoji catalog|reaction recipe quotes|linted staged replies preserve inline Discord emoji'
openspec validate restore-inline-custom-emoji --strict
```

- [ ] 3.2 Expect strict validation to pass without warnings and `git diff --name-only <apply-baseline> HEAD` to show no `openspec/specs/` paths once work is committed. Compare both `MODIFIED` requirements against the current main-spec counterparts. Retain unchanged behavior in the replacement requirements and retain guidance about optional use, discovery, and Unicode in the human checklist where it concerns wording. Mark tasks complete only after the focused gates and human checklist pass. Main specs remain unchanged until normal archive sync.
