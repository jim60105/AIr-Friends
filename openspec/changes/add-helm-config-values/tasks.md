# Tasks

Change scope: one environment variable, its chart value, tests, and documentation. No lint-runtime, config-loader parsing, chart-mount, or chart-version work. Complete tasks in order; after each, run its verification command and only proceed on the stated expected state.

## 1. Map and parse `AGENT_OUTBOUND_LINT_CHECKS`

Files: `src/utils/env.ts`, `tests/utils/env.test.ts`.

- [ ] 1.1 In `src/utils/env.ts`, import `ConfigError` and `ErrorCode` from `../types/errors.ts` (that module imports nothing, so no cycle), and add `AGENT_OUTBOUND_LINT_CHECKS: "skills.outboundLint.checks"` to `ENV_MAPPINGS` beside `AGENT_EXTERNAL_SKILLS` and the other JSON-array entries.
- [ ] 1.2 Add the local helpers `outboundLintEnvError()` (returns `ConfigError(ErrorCode.CONFIG_INVALID, "AGENT_OUTBOUND_LINT_CHECKS must be a JSON array of absolute checker paths", { field: "AGENT_OUTBOUND_LINT_CHECKS" })`) and `setOutboundLintChecks(config, checks)`. The setter MUST NOT use `setNestedProperty`: create `skills` when absent or `null`, throw the same named error when `skills` is a scalar or array, create `outboundLint` when absent, leave a present `null`/scalar/array `outboundLint` untouched so `validateConfig` rejects it as `skills.outboundLint`, and otherwise assign `checks`.
- [ ] 1.3 In `applyEnvOverrides`, immediately after the `value !== undefined && value !== ""` guard and before the boolean/number/comma-list chain, add the dedicated branch: `JSON.parse(value)`; on parse failure throw `outboundLintEnvError()`; throw it when the parsed value is neither `null` nor an array; otherwise call `setOutboundLintChecks(config, parsed)` and `continue`. Do not validate elements here, do not probe paths, and do not fall back to the sibling `continue`-on-invalid-JSON behavior.
- [ ] 1.4 In `tests/utils/env.test.ts`, add tests in the existing set/`delete process.env` style: a valid JSON array lands in order on `config.skills.outboundLint.checks`; malformed JSON, a JSON object, a JSON string, `true`, and `123` each throw `ConfigError` with code `ErrorCode.CONFIG_INVALID`, `context.field === "AGENT_OUTBOUND_LINT_CHECKS"`, and a message containing `AGENT_OUTBOUND_LINT_CHECKS`; `null` and `[]` are assigned as-is; absent `skills` and `skills: null` are created; a scalar or array `skills` throws the named error; a present `outboundLint: null` or scalar is left untouched; an empty string leaves the config untouched.

Verify: `bun --no-env-file test --isolate tests/utils/env.test.ts`

Expected: all tests pass, including the new cases.

## 2. Prove the override at config-load level

File: `tests/core/config-loader.test.ts` (extend the existing outbound-lint section near `outboundBaseConfig`).

- [ ] 2.1 Wrap the existing "omitted section and omitted checks are disabled" test in `withEnv("AGENT_OUTBOUND_LINT_CHECKS", undefined, ...)` so an ambient developer environment cannot change its result.
- [ ] 2.2 Add a test with no YAML outbound-lint section and env `["/nonexistent/a.sh","/nonexistent/b.py"]`: `loadConfig(dir)` yields exactly that array on `skills.outboundLint?.checks`.
- [ ] 2.3 Add a test with YAML `checks: ["/yaml/one.sh"]` plus env `["/env/two.sh"]`: the environment array wins.
- [ ] 2.4 Add a test with env `[not json`: rejects with `ConfigError`, `ErrorCode.CONFIG_INVALID`, `context.field === "AGENT_OUTBOUND_LINT_CHECKS"`, and a message naming the variable; assert loading stops rather than returning a config without lint.
- [ ] 2.5 Add tests with env `[]` and env `null`: reject with `ErrorCode.CONFIG_INVALID` and `context.field === "skills.outboundLint.checks"`.
- [ ] 2.6 Add a test with env `["relative/check.sh"]`: rejects with `context.field === "skills.outboundLint.checks"` and the element index, through the existing validation.
- [ ] 2.7 Add parent-mapping tests: YAML `skills: []` plus the env override rejects with `context.field === "AGENT_OUTBOUND_LINT_CHECKS"`; YAML `skills.outboundLint: null` plus the env override rejects with `context.field === "skills.outboundLint"` and the section is not repaired.

Use the existing `withTestConfig` and `withEnv` helpers (`tests/core/config-loader.test.ts:25-35`, `:282-302`); do not hand-roll `process.env` cleanup.

Verify: `bun --no-env-file test --isolate tests/core/config-loader.test.ts`

Expected: the new cases and every existing outbound-lint/config test pass.

## 3. Expose the chart value and its rollout

Files: `helm/values.yaml`, `helm/templates/_helpers.tpl`, `helm/templates/secret.yaml`, `helm/templates/deployment.yaml`.

- [ ] 3.1 Capture the current render before editing: `helm template air-friends helm/ > /tmp/helm-default-before.yaml`.
- [ ] 3.2 In `helm/values.yaml`, after the `agentExternalSkills` block, add the top-level `outboundLintChecks: []` block with the commented three-checker example. The comment must state: the list is rendered as JSON in `AGENT_OUTBOUND_LINT_CHECKS`; a non-empty list overrides `skills.outboundLint.checks` from any YAML file; every path must be absolute; the stock image already ships the three example checkers, and any other executable must already exist in the container (installed by `agentExternalSkills` into `AGENT_SKILLS_DIR`, default `/home/air/.agents/skills`, or baked into a derived image); a read-only location is preferable because the skill root is agent-writable; do not also set `env.AGENT_OUTBOUND_LINT_CHECKS` because the chart rejects both. Also replace the stale `env.AGENT_SKILLS_DIR` comment that says outbound lint has no chart value.
- [ ] 3.3 In `helm/templates/_helpers.tpl`, add `air-friends.outboundLintValue`: return `.Values.outboundLintChecks | toJson` when the list is non-empty, else `.Values.env.AGENT_OUTBOUND_LINT_CHECKS | default ""`, else the empty string.
- [ ] 3.4 In `helm/templates/secret.yaml`, add a top-of-template `fail` when both `.Values.outboundLintChecks` and `.Values.env.AGENT_OUTBOUND_LINT_CHECKS` are set (message names both as mutually exclusive), and after the `agentAutoApproveSkills` block emit `AGENT_OUTBOUND_LINT_CHECKS: {{ .Values.outboundLintChecks | toJson | quote }}` only when `.Values.outboundLintChecks` is non-empty. Leave the existing `.Values.env` range untouched so the environment-key channel still emits exactly one key when used alone.
- [ ] 3.5 In `helm/templates/deployment.yaml`, add a pod-template `metadata.annotations` block only when `include "air-friends.outboundLintValue" .` is non-empty: `checksum/outbound-lint: {{ $value | sha256sum | quote }}`. Do not bump `helm/Chart.yaml`; release versioning is not part of this change and a bump would change `helm.sh/chart` labels in the default render.

Verify:

```sh
helm lint helm/
helm template air-friends helm/ | diff /tmp/helm-default-before.yaml -
```

Expected: lint passes; the diff is empty (default values add no Secret key and no annotation).

## 4. Update operator and API documentation

Files: `.env.example`, `config.example.yaml`, `docs/reference/config-schema.md`, `src/types/config.ts`, `CHANGELOG.md`.

- [ ] 4.1 In `.env.example`, replace the "Outbound message lint is configured ONLY in YAML / no environment variable" lines with a commented `AGENT_OUTBOUND_LINT_CHECKS` example (JSON array of absolute paths), stating that it overrides the YAML key, that an empty value leaves YAML authoritative, and that malformed JSON fails startup.
- [ ] 4.2 In `config.example.yaml`, keep the YAML `skills.outboundLint` example and fix its comment: the YAML form is equivalent to the `AGENT_OUTBOUND_LINT_CHECKS` JSON environment variable and the Helm value `outboundLintChecks`; the environment override wins over this file; omit the section to disable only when no environment override is set.
- [ ] 4.3 In `docs/reference/config-schema.md`, add `AGENT_OUTBOUND_LINT_CHECKS` to the environment column of row 58 and stop describing the setting as YAML-only; rewrite the paragraph at line 66 to state the three sources, env-over-YAML precedence, the JSON array shape, and that malformed environment input fails startup instead of silently disabling lint. Keep zh-TW wording consistent with the project's Chinese content guideline.
- [ ] 4.4 In `src/types/config.ts`, update the `OutboundLintConfig` comment: the checks list comes from YAML or `AGENT_OUTBOUND_LINT_CHECKS`, and the environment override wins.
- [ ] 4.5 In `CHANGELOG.md`, update the Unreleased outbound-lint entry so it no longer calls the setting YAML-only and names the environment variable and the Helm value.
- [ ] 4.6 Make no edit to `AGENTS.md`: its audit table is scoped to OMP-related names (see "Batch Configuration-Documentation Consistency Audit") and this is not one; do not add a row.

Verify: `bun --no-env-file test --isolate tests/utils/config-trio-sync.test.ts tests/utils/omp-packaging.test.ts tests/core/bundled-skills.test.ts`

Expected: all pass; `helm/values.yaml` still parses and the trio's OMP audit is unaffected.

## 5. Final acceptance sweep

- [ ] 5.1 Run the full test gate: `bun --no-env-file test --isolate tests/utils/env.test.ts tests/core/config-loader.test.ts tests/utils/config-trio-sync.test.ts tests/utils/omp-packaging.test.ts tests/core/bundled-skills.test.ts`
- [ ] 5.2 Confirm the default chart render is unchanged and lint clean: `helm lint helm/` then `helm template air-friends helm/ | diff /tmp/helm-default-before.yaml -`
- [ ] 5.3 Hand-inspect the enabled render with a values file containing `outboundLintChecks` set to the three skill-checker paths: `helm template air-friends helm/ -f /tmp/outbound-lint-values.yaml`. Confirm the rendered Secret contains `AGENT_OUTBOUND_LINT_CHECKS` as one JSON array holding exactly those three absolute paths in order, and the pod template carries `checksum/outbound-lint`.
- [ ] 5.4 Confirm rollout sensitivity by hand: render with one path, then with two paths, and confirm the annotation changes; render with `outboundLintChecks: []` and confirm the key and annotation are both absent.
- [ ] 5.5 Confirm the two-channel rejection: render with both `outboundLintChecks` and `env.AGENT_OUTBOUND_LINT_CHECKS` set and confirm a non-zero exit whose message names both as mutually exclusive.

Expected: every command passes and the inspected output matches 5.3-5.5. Do not commit rendered manifests, add chart tests, or change CI.
