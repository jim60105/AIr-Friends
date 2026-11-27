# Design

## Decision

`skills.outboundLint.checks` becomes settable the same way as every other chart-settable option: an environment variable. Add `AGENT_OUTBOUND_LINT_CHECKS` to `ENV_MAPPINGS`, parse it as a JSON array, and expose it in `helm/values.yaml` as the top-level `outboundLintChecks` list rendered into the existing chart Secret.

No config file is mounted, no ConfigMap or container volume is added, and the application's config-file loading is untouched. The environment override runs last in `loadConfig` (`src/core/config-loader.ts:1724-1725`), so the chart value wins over any YAML file, including a mounted one. Because a Secret update does not restart running containers, the Deployment pod template carries a checksum annotation derived from the effective override; the annotation is absent when no override is emitted.

## Observed facts

- `ENV_MAPPINGS` (`src/utils/env.ts:17`) already maps JSON-array settings: `CHANNELS`, `IDENTITIES`, `MODEL_ROUTING_RULES`, `SELF_RESEARCH_RSS_FEEDS`, `AGENT_EXTERNAL_SKILLS`, `AGENT_MCP_SERVERS`. `applyEnvOverrides` (`src/utils/env.ts:250-347`) coerces `"true"`, `"false"`, integers, and floats before its JSON branches, then calls `setNestedProperty`.
- `setNestedProperty` (`src/utils/env.ts:233-249`) treats `null` and arrays as objects and replaces scalar parents. Descending through a `null` parent throws a raw `TypeError`, and attaching a property to an array would hide the override from validation. It is therefore not safe for this mapping.
- `loadConfig` merges `DEFAULT_CONFIG` → `config.yaml` → `config.{ENV}.yaml` → environment overrides, then validates (`src/core/config-loader.ts:1699-1739`).
- `validateOutboundLintConfig` (`src/core/config-loader.ts:1540-1578`) enforces the final shape and never probes paths: `skills.outboundLint` must be a mapping, `checks` a non-empty array of non-empty absolute strings without NUL, with `field` context `skills.outboundLint` or `skills.outboundLint.checks` and `index` on element errors. It returns early when `skills` is not a plain object, so a malformed parent must be rejected before assignment.
- The chart's Secret template already renders `agentExternalSkills` at `helm/templates/secret.yaml:19-21`, and `helm/values.yaml` declares native lists as top-level keys (`agentExternalSkills`, `agentAutoApproveSkills`, `channels`). The Deployment consumes the Secret via `envFrom` (`helm/templates/deployment.yaml:39-41`): Kubernetes does not refresh a running container's environment when that Secret changes.
- The three named checkers are bundled skills: `src/core/bundled-skills.ts` lists `writing-style-guideline`, `chinese-content-writing-guideline`, and `chinese-traditional-conversion`, and the image copies `skills/` to `/home/air/.agents/skills/` (`Containerfile`). The stock image therefore already contains them; `agentExternalSkills` is for other skills and rejects bundled names as collisions.
- Outbound-lint runtime semantics are unchanged: no startup probing, so a missing or non-executable checker surfaces as `SKILL_OUTBOUND_LINT_UNAVAILABLE` when a covered delivery spawns it.
- `tests/core/config-loader.test.ts` already provides `withTestConfig` (`:25-35`) for the temp YAML and `withEnv` (`:282-302`) for restoring a process environment variable.

## Rejected alternative: mount a values-rendered config file

The earlier direction was to render arbitrary `config` YAML into a ConfigMap and mount it read-only at `/app/config.yaml` via `subPath`. It was dropped after verifying the consequences:

- Replacing `/app/config.yaml` discards the image-baked `config.example.yaml`, and the application requires fields that `DEFAULT_CONFIG` does not supply. Loading a file containing only `skills.outboundLint.checks` fails: `ConfigError 1003 Missing required configuration fields: agent.systemPromptPath, workspace.repoPath, workspace.workspacesDir`. Those three keys also have no `ENV_MAPPINGS`, so the chart would have to hardcode image constants to start.
- A resolved-config comparison of full replacement versus the image base loses real defaults that are not env-mapped or code-defaulted: `agent.tokenLimit: 20000`, `platforms.discord.allowDm` / `respondToMention`, `channels`, `conversationSummary.enabled`, `audit.*`, `selfResearch.rssFeeds`, `channelWritePolicy`, `metrics.*`.
- Mounting the same file at the environment-specific layer `/app/config.<ENV>.yaml` would preserve those defaults, but it still requires a generic values-to-YAML surface, a `configSecret` credential path, an `ENV`-to-filename helper, and checksum rollout handling for one setting that an environment variable already covers.

Full replacement at `/app/config.yaml` remains available to operators as a kustomize overlay or derived image for settings the chart does not expose; the chart itself does not replace the file. This change deliberately does not add a generic chart-to-YAML mechanism.

## Environment mapping

Add to `ENV_MAPPINGS` beside the JSON-array siblings:

```ts
  // Outbound message lint checkers (JSON array of absolute paths)
  AGENT_OUTBOUND_LINT_CHECKS: "skills.outboundLint.checks",
```

Add one guarded branch in `applyEnvOverrides`, immediately after the `value !== undefined && value !== ""` check and before the generic boolean/number parsing chain:

```ts
    if (envName === "AGENT_OUTBOUND_LINT_CHECKS") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw outboundLintEnvError();
      }
      if (parsed !== null && !Array.isArray(parsed)) {
        throw outboundLintEnvError();
      }
      setOutboundLintChecks(config, parsed);
      continue;
    }
```

with the two local helpers in `src/utils/env.ts`:

```ts
function outboundLintEnvError(): ConfigError {
  return new ConfigError(
    ErrorCode.CONFIG_INVALID,
    "AGENT_OUTBOUND_LINT_CHECKS must be a JSON array of absolute checker paths",
    { field: "AGENT_OUTBOUND_LINT_CHECKS" },
  );
}

/**
 * Assign the parsed override without the generic setter's parent coercion.
 * Never repairs a malformed `outboundLint` section: validateConfig owns that
 * error, and silently replacing it would mask an operator mistake.
 */
function setOutboundLintChecks(config: Record<string, unknown>, checks: unknown): void {
  let skills = config["skills"];
  if (skills === undefined || skills === null) {
    skills = {};
    config["skills"] = skills;
  } else if (typeof skills !== "object" || Array.isArray(skills)) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "AGENT_OUTBOUND_LINT_CHECKS cannot be applied: skills must be a mapping",
      { field: "AGENT_OUTBOUND_LINT_CHECKS" },
    );
  }

  const section = (skills as Record<string, unknown>)["outboundLint"];
  if (section === undefined) {
    (skills as Record<string, unknown>)["outboundLint"] = { checks };
    return;
  }
  if (section === null || typeof section !== "object" || Array.isArray(section)) {
    // Leave the malformed YAML section in place; validateConfig rejects it as
    // skills.outboundLint instead of letting the override repair it.
    return;
  }
  (section as Record<string, unknown>)["checks"] = checks;
}
```

Import `ConfigError` and `ErrorCode` from `../types/errors.ts`; that module imports nothing, so no cycle is introduced.

Why this shape:

- The guard precedes the generic coercion chain; otherwise `true`, `123`, and bare strings would be converted and reach validation with the wrong field. Empty string still means "not set" because the outer check skips it.
- Invalid JSON and non-array JSON objects/strings/numbers/booleans hard-fail and name the variable. The older siblings `continue`; doing that here would leave outbound lint silently off while the operator believes the chart enabled it. The divergence is intentional and localized.
- `null` and `[]` are assigned and then rejected by `validateOutboundLintConfig` with field `skills.outboundLint.checks`, keeping empty/null behavior identical to the YAML path.
- A missing or `null` `skills` section is created. A non-mapping `skills` (array or scalar) fails before `validateOutboundLintConfig` can early-return, which is the only way a silently disabled gate could survive. A malformed present `outboundLint` section is never overwritten; existing validation fails startup on `skills.outboundLint`.
- Element rules stay in `validateOutboundLintConfig`; no validation is duplicated in `env.ts` and no executable is probed.
- Precedence is the existing one: YAML file value < `AGENT_OUTBOUND_LINT_CHECKS` (which the chart value renders).

## Chart contract

`helm/templates/_helpers.tpl` gains one helper returning the effective override string (JSON for the native list, the raw value for the environment-key channel, empty when neither is set):

```gotemplate
{{/*
Effective outbound-lint override: the native list rendered as JSON, else a raw
AGENT_OUTBOUND_LINT_CHECKS value from the env map. Empty means "no override".
Both channels set is rejected by secret.yaml so this helper never has to choose.
*/}}
{{- define "air-friends.outboundLintValue" -}}
{{- if .Values.outboundLintChecks -}}
{{- .Values.outboundLintChecks | toJson -}}
{{- else -}}
{{- .Values.env.AGENT_OUTBOUND_LINT_CHECKS | default "" -}}
{{- end -}}
{{- end }}
```

`helm/values.yaml`, placed after `agentExternalSkills`:

```yaml
# -- Outbound message lint checkers (native YAML list, rendered as the JSON
# environment variable AGENT_OUTBOUND_LINT_CHECKS). When non-empty it overrides
# any skills.outboundLint.checks in a mounted config file. The stock image
# already ships the three skill checkers below; any other checker executable
# must exist in the container (install it with agentExternalSkills into
# AGENT_SKILLS_DIR, or bake it into a derived image). Prefer a read-only
# location — the skill root is agent-writable, so a checker stored there can be
# modified by the agent it polices. Every entry must be an absolute path.
# Do not also set env.AGENT_OUTBOUND_LINT_CHECKS: the chart rejects both.
outboundLintChecks: []
  # Example:
  # - /home/air/.agents/skills/writing-style-guideline/scripts/lint.sh
  # - /home/air/.agents/skills/chinese-content-writing-guideline/scripts/lint.sh
  # - /home/air/.agents/skills/chinese-traditional-conversion/scripts/convert.py
```

`helm/templates/secret.yaml` rejects two channels at the top of the template, and keeps emitting the native list only when non-empty:

```yaml
{{- if and .Values.outboundLintChecks .Values.env.AGENT_OUTBOUND_LINT_CHECKS }}
{{- fail "outboundLintChecks and env.AGENT_OUTBOUND_LINT_CHECKS are mutually exclusive; set only one" }}
{{- end }}
```

```yaml
  {{- if .Values.outboundLintChecks }}
  AGENT_OUTBOUND_LINT_CHECKS: {{ .Values.outboundLintChecks | toJson | quote }}
  {{- end }}
```

The environment-key channel keeps working through the existing `.Values.env` range, so exactly one Secret key is ever emitted. `toJson | quote` produces one YAML string whose content is the JSON array; JSON escapes quotes and backslashes in paths, and no `b64enc` is needed with `stringData`.

`helm/templates/deployment.yaml` adds a pod-template annotation only when the effective value is non-empty:

```yaml
    metadata:
      labels:
        app: air-friends
        {{- include "air-friends.selectorLabels" . | nindent 8 }}
      {{- $outboundLint := include "air-friends.outboundLintValue" . }}
      {{- if $outboundLint }}
      annotations:
        checksum/outbound-lint: {{ $outboundLint | sha256sum | quote }}
      {{- end }}
```

This is what rolls the Deployment when the value is enabled, changed, or cleared: `envFrom` Secret changes alone never restart containers. With no override the annotation block is absent, so the default render is byte-identical to today. The chart version is not bumped in this change; version bumps are release preparation and would change the `helm.sh/chart` label in every resource, breaking the literal default-render comparison for no functional gain.

## Documentation

- `.env.example`: replace the "configured ONLY in YAML / no environment variable" note with the commented JSON-array example, stating that it overrides the YAML key, that an empty value leaves YAML authoritative, and that malformed JSON fails startup.
- `config.example.yaml`: keep the YAML example, replace the "YAML only — no environment variable and no Helm value" wording with the equivalence to `AGENT_OUTBOUND_LINT_CHECKS` and the Helm value `outboundLintChecks`, and the env-over-YAML override direction. Qualify "omit to disable" with "when no environment override is set".
- `docs/reference/config-schema.md`: row 58 gains `AGENT_OUTBOUND_LINT_CHECKS` in the environment column; the paragraph at line 66 states the three sources, env-over-YAML precedence, the JSON array shape, and the hard failure on malformed environment input. zh-TW wording follows the project's Chinese content guideline.
- `src/types/config.ts`: the `OutboundLintConfig` comment stops saying YAML-only.
- `CHANGELOG.md`: the Unreleased outbound-lint entry stops calling the setting YAML-only and names the environment variable and Helm value.
- `AGENTS.md`: no row. Its audit table is explicitly scoped to OMP-related names (`AGENTS.md:1558-1565`) and `tests/utils/config-trio-sync.test.ts` enforces only that scope; `AGENT_OUTBOUND_LINT_CHECKS` is not OMP-related. The task records this decision instead of editing the table.
- The `.env.example`, `config.example.yaml`, `helm/values.yaml`, `src/types/config.ts`, `CHANGELOG.md`, and `docs/reference/config-schema.md` wording is the human-reviewed operator-facing reference. Tests do not assert its text.

## Tests

`tests/utils/env.test.ts` (existing file, existing set/`delete process.env` style):

- Valid JSON array sets `skills.outboundLint.checks` in order.
- Malformed JSON throws `ConfigError` with `ErrorCode.CONFIG_INVALID`, field `AGENT_OUTBOUND_LINT_CHECKS`, and a message containing the variable name.
- JSON object, JSON string, `true`, and `123` throw the same named error (proves the branch precedes boolean/number coercion).
- `null` and `[]` are assigned as-is (validation is covered in the loader test).
- Absent `skills` and `skills: null` create the mapping.
- `skills` as a scalar or array throws the named error.
- A present `outboundLint: null` or scalar is left untouched (no throw here; the loader test asserts the validation error).
- Empty string does not override.

`tests/core/config-loader.test.ts` (existing outbound-lint section, using `withTestConfig` and `withEnv`):

- With no YAML outbound-lint section, the environment array reaches `skills.outboundLint.checks`.
- With YAML checks plus the environment variable, the environment array wins.
- Malformed env JSON fails `loadConfig` with `CONFIG_INVALID`, field `AGENT_OUTBOUND_LINT_CHECKS`, and a message naming it.
- `[]` and `null` fail `loadConfig` with field `skills.outboundLint.checks`.
- A relative element supplied through the environment fails with field `skills.outboundLint.checks` and its index.
- `skills: []` in YAML plus the environment override fails with field `AGENT_OUTBOUND_LINT_CHECKS`.
- `skills.outboundLint: null` in YAML plus the environment override fails with field `skills.outboundLint` (the override does not repair it).
- The existing "omitted section disables" test is wrapped in `withEnv("AGENT_OUTBOUND_LINT_CHECKS", undefined, ...)` so an ambient developer environment cannot change its result.

No new test file is created; the existing files already run in CI.

## Verification

Implementer/operator-side, no chart harness:

- `bun --no-env-file test --isolate tests/utils/env.test.ts tests/core/config-loader.test.ts`
- `bun --no-env-file test --isolate tests/utils/config-trio-sync.test.ts tests/utils/omp-packaging.test.ts tests/core/bundled-skills.test.ts` (the tests that read `helm/values.yaml`)
- `helm lint helm/`
- `helm template air-friends helm/` compared with a pre-change capture: no diff (default values add nothing and the chart version is unchanged).
- `helm template air-friends helm/ -f <values-with-outboundLintChecks>` inspected by hand: the Secret carries `AGENT_OUTBOUND_LINT_CHECKS` as a JSON array with the three paths, the pod template carries `checksum/outbound-lint`, and changing or clearing the list changes or removes the annotation.
- `helm template` with both `outboundLintChecks` and `env.AGENT_OUTBOUND_LINT_CHECKS` exits non-zero with the mutual-exclusion message.

## Residual risks

- Environment overrides win over YAML. A mounted config file's `skills.outboundLint.checks` is masked whenever an override is set; the values comment and `config.example.yaml` state this.
- The chart renders paths without checking them. A typo or a missing skill is only discovered when the first outbound message is checked, as the existing `SKILL_OUTBOUND_LINT_UNAVAILABLE` result; a checker that starts and exits non-zero instead reports a rejection.
- Checker integrity: checkers brought in through `agentExternalSkills` live under the agent-writable skill root. Operators who need tamper resistance must place them at a read-only location (derived image or read-only volume); the values comment recommends this but the chart cannot enforce it.
- Hard-fail behavior is inconsistent with the older JSON-array variables that silently skip malformed input. That is intentional for a gate that must not silently disable, and is scoped to this one mapping.
- JSON in Helm values: a `--set` invocation needs escaping; a values file is the reliable form. The chart uses `toJson`, so quotes and backslashes in paths are handled.
- The chart value lives in the chart Secret, which is base64, not encryption; chart values already carry platform credentials, so this adds no new secret class (the checkers are paths).
- No automated chart assertion exists; the render checks above are manual by design.

## Non-goals

- Changing the lint runtime, payload-file checking, checker argv conventions, or diagnostics.
- Adding environment variables for any other YAML-only setting.
- Adding a generic values-to-YAML mount, ConfigMap, or `configSecret` path to the chart.
- CI changes, Helm installation in CI, golden renders, or chart tests.
- Dashboard or agent configuration.
- Bumping the chart or application version in this change.
