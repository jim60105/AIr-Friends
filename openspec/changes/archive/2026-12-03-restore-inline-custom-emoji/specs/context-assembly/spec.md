# Context Assembly Delta

## MODIFIED Requirements

### Requirement: Compact Custom Emoji Catalog

The system SHALL render available custom emojis under `## Available Custom Emojis` with one shared legend and one complete plain row per admitted entry. Each row SHALL begin with the exact platform text value.

#### Scenario: The shared legend distinguishes reactions, text and Unicode
- **WHEN** a catalog with one or more groups is emitted
- **THEN** a single shared legend SHALL precede the rows and describe inline values, reaction values and Unicode as separate uses
- **AND** it SHALL restrict inline custom emoji to the listed entries and state that Unicode needs no listing
- **AND** it SHALL direct copying the text before the final ` | react: ` as inline text and, when reacting is available, the value after it for `--emoji` without its note
- **AND** a lone value SHALL work for both uses

#### Scenario: Discord wrappers shorten without changing the reaction value
- **GIVEN** Discord entries with static and animated markup
- **WHEN** the catalog is rendered
- **THEN** each row SHALL begin with its exact `<:name:id>` or `<a:name:id>` markup
- **AND** its exact `name:id` reaction value SHALL follow ` | react: `

#### Scenario: Equal values share the row and overrides stay literal
- **GIVEN** unrestricted entries with shared or different platform values
- **WHEN** the catalog is rendered
- **THEN** an entry with shared values SHALL emit the value once
- **AND** an entry with different values SHALL emit the exact text and reaction values separated by ` | react: `, preserving any embedded separator, whitespace or restriction-like suffix in the text before the final separator

#### Scenario: Group order and duplicate names survive
- **GIVEN** a catalog with interleaved categories and multiple entries with the same name and different IDs
- **WHEN** the catalog is rendered within budget
- **THEN** category groups SHALL appear in first-seen order and their rows SHALL retain source order, including both IDs
- **AND** a sole uncategorized group SHALL have no category heading

#### Scenario: Restrictions annotate the reaction value
- **GIVEN** entries with sensitivity, nonempty role limits, both, or neither
- **WHEN** the catalog is rendered
- **THEN** a restricted entry SHALL include ` | react: ` and the exact reaction value even if both values are equal
- **AND** the reaction value SHALL be followed by ` (reaction restricted: sensitive)`, ` (reaction restricted: role-restricted)` or ` (reaction restricted: sensitive, role-restricted)` as applicable
- **AND** `localOnly` and an empty role list alone SHALL produce no restriction annotation

#### Scenario: Reply budget admits a whole row with its overhead or omits it
- **GIVEN** a reply or lurk reply with budget remaining after mandatory content and conversation
- **WHEN** custom emoji rows are admitted
- **THEN** admission SHALL charge the emitted section heading, legend, separators, category headings and complete rows with the existing token estimator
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
