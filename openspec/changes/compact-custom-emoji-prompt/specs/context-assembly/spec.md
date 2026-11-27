# Spec Delta

## ADDED Requirements

### Requirement: Compact Custom Emoji Catalog

The system SHALL render available custom emojis under `## Available Custom Emojis` with one shared legend and one plain row per admitted entry. Each row SHALL begin with the exact platform reaction value and encode the exact text value. Only complete rows SHALL be admitted.

#### Scenario: The shared legend distinguishes reactions, text and Unicode
- **WHEN** the catalog is emitted
- **THEN** the legend SHALL limit custom emoji to the listed entries and state that Unicode emoji need no entry
- **AND** it SHALL direct copying the first value verbatim to `react-message --emoji` when reacting is available, excluding annotations
- **AND** it SHALL distinguish literal shared text, the static and animated Discord wrappers, and a literal text override

#### Scenario: Discord wrappers shorten without changing the reaction value
- **GIVEN** a Discord-shaped reaction key and its exact static or animated text wrapper
- **WHEN** the catalog is rendered
- **THEN** the row SHALL begin with the verbatim `name:id` and omit the redundant wrapper
- **AND** only the animated wrapper SHALL add `(animated)`, based on the supplied text value

#### Scenario: Equal values share the row and overrides stay literal
- **GIVEN** equal adapter values or a text value that does not match the corresponding Discord wrapper
- **WHEN** the catalog is rendered
- **THEN** an unambiguous shared value such as `:name:` SHALL appear once
- **AND** an unequal text value without an exact wrapper match or an equal Discord-shaped value SHALL appear verbatim after ` | text: `
- **AND** all text after that separator SHALL remain literal, including any suffix that looks like a reaction restriction

#### Scenario: Group order and duplicate names survive
- **GIVEN** a catalog with interleaved categories and multiple entries with the same name and different IDs
- **WHEN** the catalog is rendered within budget
- **THEN** category groups SHALL appear in first-seen order and their rows SHALL retain source order, including both IDs
- **AND** a sole uncategorized group SHALL have no category heading

#### Scenario: Restrictions annotate the reaction value
- **GIVEN** entries with sensitivity, nonempty role limits, both, or neither
- **WHEN** the catalog is rendered
- **THEN** the reaction value and any animation marker SHALL be followed by ` (reaction restricted: sensitive)`, ` (reaction restricted: role-restricted)` or ` (reaction restricted: sensitive, role-restricted)` as applicable, ahead of any text override
- **AND** `localOnly` and an empty role list alone SHALL produce no restriction annotation

#### Scenario: Reply budget admits a whole row with its overhead or omits it
- **GIVEN** a reply or lurk reply with budget remaining after mandatory content and conversation
- **WHEN** custom emoji rows are admitted
- **THEN** their admission SHALL charge the emitted section heading, legend, separators, category headings and complete rows with the existing token estimator
- **AND** a group that contributes no row SHALL have no heading
- **AND** if the catalog is empty or no row fits, the entire section SHALL be absent

#### Scenario: Spontaneous rendering shares the capped catalog
- **GIVEN** a spontaneous post with or without available custom emojis
- **WHEN** its prompt is rendered
- **THEN** `availableEmojis` SHALL carry the same compact section when entries are available and an empty string otherwise
- **AND** the spontaneous catalog SHALL have no reply-budget cutoff
- **AND** the shared catalog SHALL leave the spontaneous prohibition on reacting in effect

#### Scenario: Catalogs keep the row cap
- **GIVEN** more than 50 eligible entries that fit the applicable budget
- **WHEN** any prompt path renders the catalog
- **THEN** the first 50 rows in group order SHALL be emitted
