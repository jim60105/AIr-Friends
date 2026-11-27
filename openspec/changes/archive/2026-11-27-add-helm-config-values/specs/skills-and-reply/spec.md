# Spec Delta

## REMOVED Requirements

### Requirement: Outbound Lint Configuration

**Reason**: Replaced by `Outbound Lint Configuration And Sources`. The setting is no longer YAML-only: the retired block's last scenario asserted that no environment variable or Helm value could enable the feature, which this change makes false.

**Migration**: Existing YAML `skills.outboundLint.checks` keeps working unchanged. Operators may instead set the `AGENT_OUTBOUND_LINT_CHECKS` JSON array, or the chart value `outboundLintChecks` that renders it; both override the YAML value.

## ADDED Requirements

### Requirement: Outbound Lint Configuration And Sources

The system SHALL read an optional ordered `skills.outboundLint.checks` array of absolute checker paths; omission disables linting. The value MAY come from YAML, from `AGENT_OUTBOUND_LINT_CHECKS`, or from the chart's `outboundLintChecks` value; environment overrides SHALL win over YAML. A present `outboundLint` MUST be a mapping and a present `checks` MUST be a non-empty array of non-empty absolute strings without NUL, else startup fails with `CONFIG_INVALID`.

#### Scenario: Omitted section disables the feature

- **WHEN** `skills.outboundLint` or its `checks` key is omitted from YAML and `AGENT_OUTBOUND_LINT_CHECKS` is unset or empty
- **THEN** startup SHALL succeed and no outbound checker SHALL run for any skill

#### Scenario: Valid operator configuration

- **GIVEN** the YAML below under `skills:`
  ```yaml
  outboundLint:
    checks:
      - /home/air/.agents/skills/writing-style-guideline/scripts/lint.sh
      - /home/air/.agents/skills/chinese-content-writing-guideline/scripts/lint.sh
      - /home/air/.agents/skills/chinese-traditional-conversion/scripts/convert.py
  ```
- **WHEN** the configuration is loaded
- **THEN** startup SHALL succeed and preserve the array order
- **AND** it SHALL NOT probe whether any path exists, is executable, or has an interpreter

#### Scenario: Invalid shapes fail at startup

- **WHEN** `skills.outboundLint` is not a mapping, or a present `checks` is `null`, an empty list, a non-array, or contains a non-string, empty, relative, or NUL-containing element
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** a malformed section SHALL name `skills.outboundLint`, a malformed list SHALL name `skills.outboundLint.checks`, and an element error SHALL add its index

### Requirement: Outbound Lint Environment Override

`AGENT_OUTBOUND_LINT_CHECKS` SHALL map to `skills.outboundLint.checks`. Invalid JSON or a non-array other than `null` SHALL fail startup with `ConfigError` code `CONFIG_INVALID` naming the variable, never silently disabling linting. `[]` and `null` SHALL reach existing validation. Parsed arrays SHALL be validated like YAML values, in order, without probing executables; a malformed parent section SHALL never let the override be silently discarded.

#### Scenario: Valid JSON array is applied

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds `["/opt/a/lint.sh","/opt/b/convert.py"]`
- **WHEN** the configuration is loaded
- **THEN** `skills.outboundLint.checks` SHALL equal that array in order
- **AND** startup SHALL NOT check that either path exists or is executable

#### Scenario: Environment value overrides YAML

- **GIVEN** YAML sets `skills.outboundLint.checks` to one list and `AGENT_OUTBOUND_LINT_CHECKS` holds a different JSON array
- **WHEN** the configuration is loaded
- **THEN** `skills.outboundLint.checks` SHALL be the environment array, in its given order

#### Scenario: Malformed JSON fails startup visibly

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds `[not json`
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** its message and field context SHALL name `AGENT_OUTBOUND_LINT_CHECKS`
- **AND** the load SHALL NOT continue with linting disabled

#### Scenario: Non-array JSON fails startup visibly

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds a JSON object, string, number, or boolean
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** its message and field context SHALL name `AGENT_OUTBOUND_LINT_CHECKS`

#### Scenario: Empty array and null keep YAML-shaped validation errors

- **GIVEN** `AGENT_OUTBOUND_LINT_CHECKS` holds `[]` or `null`
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** the field context SHALL be `skills.outboundLint.checks`

#### Scenario: Non-mapping skills parent fails visibly

- **GIVEN** YAML sets `skills` to a scalar or an array and `AGENT_OUTBOUND_LINT_CHECKS` holds a valid JSON array
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** the field context SHALL name `AGENT_OUTBOUND_LINT_CHECKS`

#### Scenario: Malformed outboundLint section is not repaired

- **GIVEN** YAML sets `skills.outboundLint` to `null`, a scalar, or an array and `AGENT_OUTBOUND_LINT_CHECKS` holds a valid JSON array
- **WHEN** the configuration is loaded
- **THEN** loading SHALL throw a `ConfigError` with `ErrorCode.CONFIG_INVALID`
- **AND** the field context SHALL be `skills.outboundLint`
- **AND** the environment override SHALL NOT replace the malformed section

### Requirement: Outbound Lint Chart Value

The Helm chart SHALL expose a top-level `outboundLintChecks` array. A non-empty list SHALL render `AGENT_OUTBOUND_LINT_CHECKS` in the chart Secret as its JSON serialization. An empty list SHALL contribute no override. Setting both `outboundLintChecks` and `env.AGENT_OUTBOUND_LINT_CHECKS` SHALL fail rendering. The chart SHALL NOT verify that listed executables exist.

#### Scenario: Non-empty value renders the Secret key

- **GIVEN** `outboundLintChecks` lists three absolute checker paths
- **WHEN** the chart is rendered
- **THEN** the chart Secret SHALL contain `AGENT_OUTBOUND_LINT_CHECKS` equal to their JSON array
- **AND** no other configuration key SHALL be required to enable linting

#### Scenario: Empty value renders no override

- **GIVEN** `outboundLintChecks` is empty or unset and `env.AGENT_OUTBOUND_LINT_CHECKS` is unset
- **WHEN** the chart is rendered
- **THEN** the chart Secret SHALL NOT contain `AGENT_OUTBOUND_LINT_CHECKS`
- **AND** a mounted YAML `skills.outboundLint.checks` list SHALL remain effective

#### Scenario: Two chart channels are rejected

- **GIVEN** both `outboundLintChecks` and `env.AGENT_OUTBOUND_LINT_CHECKS` are set
- **WHEN** the chart is rendered
- **THEN** rendering SHALL fail with a message naming both as mutually exclusive

### Requirement: Outbound Lint Override Rollout

When the effective outbound-lint override is non-empty, the Deployment pod template SHALL carry a checksum annotation derived from that effective value. The annotation SHALL be absent when no override is emitted. Enabling, changing, or clearing the override SHALL change or remove the annotation so the Deployment rolls.

#### Scenario: Override adds a content-sensitive annotation

- **GIVEN** two renders that differ only in the effective outbound-lint override
- **WHEN** their Deployment pod templates are compared
- **THEN** the checksum annotation values SHALL differ
- **AND** identical override values SHALL produce identical annotation values

#### Scenario: No override leaves the pod template untouched

- **GIVEN** neither `outboundLintChecks` nor `env.AGENT_OUTBOUND_LINT_CHECKS` is set
- **THEN** the Deployment pod template SHALL carry no outbound-lint annotation

#### Scenario: Clearing the override removes the annotation

- **GIVEN** a render with `outboundLintChecks` set and a render with it empty
- **WHEN** their Deployment pod templates are compared
- **THEN** the second SHALL carry no outbound-lint annotation
- **AND** the change SHALL roll the Deployment
