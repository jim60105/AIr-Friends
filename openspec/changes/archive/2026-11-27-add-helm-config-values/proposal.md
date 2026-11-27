# Proposal

## Why

`skills.outboundLint.checks` is the only outbound-lint switch, and it is YAML-only. Operators installing `helm/` cannot set it from values without hand-maintaining a config file or forking the chart, so the gate stays off or drifts from what the operator believes is deployed. Every other chart-settable setting already flows through an environment variable.

## What Changes

- Add `AGENT_OUTBOUND_LINT_CHECKS` to `ENV_MAPPINGS` (`src/utils/env.ts`), mapping to `skills.outboundLint.checks` and parsed as a JSON array in the same style as `AGENT_EXTERNAL_SKILLS`. Public shape: `["/home/air/.agents/skills/writing-style-guideline/scripts/lint.sh", ...]`. The override writes through a dedicated parent walk instead of the generic `setNestedProperty`: a missing or `null` `skills` section is created, a non-mapping `skills` fails startup naming the variable, and a malformed present `skills.outboundLint` is left for existing validation instead of being silently repaired.
- Malformed JSON or a non-array (other than `null`) fails startup with a `ConfigError` whose code is `CONFIG_INVALID` and whose message names `AGENT_OUTBOUND_LINT_CHECKS`. It never falls through to a silent skip like the older JSON siblings, because that would leave the gate off while the operator believes it is on. `[]` and `null` remain ordinary `validateConfig` errors against `skills.outboundLint.checks`, exactly as the YAML path enforces today.
- Existing validation is reused unchanged: a non-empty array of non-empty absolute path strings without NUL, no executable probing. Environment overrides apply last, so the variable (and therefore the chart value) wins over any YAML file or mounted config.
- Add the top-level chart value `outboundLintChecks: []`, in the same style as `agentExternalSkills`/`channels`, rendered into the chart Secret as `AGENT_OUTBOUND_LINT_CHECKS` only when non-empty, with the three-checker example. The stock image already ships those three skill checkers; other checkers must already exist in the container (installed by `agentExternalSkills` into `AGENT_SKILLS_DIR`, or baked into a derived image), and a read-only location is preferable because the skill root is agent-writable. Setting both `outboundLintChecks` and `env.AGENT_OUTBOUND_LINT_CHECKS` fails rendering instead of silently choosing one.
- Roll the Deployment when the override is enabled, changed, or cleared: a Secret update does not restart containers that read it through `envFrom`, so the pod template carries a checksum annotation derived from the effective override value and omits it entirely when no override is emitted.
- Correct the documents that currently claim the setting is YAML-only with no environment variable and no Helm value: `.env.example`, `config.example.yaml`, `docs/reference/config-schema.md`, the `OutboundLintConfig` comment in `src/types/config.ts`, the Unreleased changelog entry, and the stale comment in `helm/values.yaml`.
- Tests: unit tests in `tests/utils/env.test.ts` for valid, malformed, non-array, and parent-mapping input, and config-loader tests proving the variable reaches `skills.outboundLint.checks`, wins over YAML, and still trips existing shape validation.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `skills-and-reply`: the existing **Outbound Lint Configuration** requirement loses its "YAML is the only configuration surface" scenario and gains the environment/chart source plus its precedence; a new **Outbound Lint Environment Override** requirement owns the JSON parsing, the hard-failure rule, and the chart value that renders it.

## Impact

`src/utils/env.ts`, `tests/utils/env.test.ts`, `tests/core/config-loader.test.ts`, `helm/values.yaml`, `helm/templates/secret.yaml`, `helm/templates/deployment.yaml`, `helm/templates/_helpers.tpl`, `.env.example`, `config.example.yaml`, `docs/reference/config-schema.md`, `src/types/config.ts` (comment only), and `CHANGELOG.md`. No lint runtime, payload handling, other YAML-only setting, chart mounting, chart version bump, or CI change. `AGENTS.md`'s audit table is scoped to OMP-related names, so this non-OMP field needs no row; the trio-sync test keeps enforcing that scope.

Verification: the two named Bun test files plus the existing tests that read `helm/values.yaml`, and operator-side `helm lint helm/` with a hand-inspected `helm template`. No chart test harness and no golden output.

Operator-facing wording in `.env.example`, `config.example.yaml`, the `helm/values.yaml` `outboundLintChecks` block, and `docs/reference/config-schema.md` is the human-reviewed reference for tone, clarity, and fidelity to operator intent; tests do not assert its wording.
