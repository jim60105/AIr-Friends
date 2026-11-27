# Spec Delta

## ADDED Requirements

### Requirement: Compact Custom Emoji Catalog

The system SHALL render available custom emojis as a shared legend and one plain row per admitted entry, with the exact platform reaction value first and enough information to recover the exact text value. It SHALL preserve grouping and restriction metadata and admit only complete rows.

#### Scenario: Discord wrappers shorten without changing the reaction value
- **GIVEN** a Discord-shaped reaction key and its exact static or animated text wrapper
- **WHEN** the catalog is rendered
- **THEN** the row SHALL begin with the verbatim `name:id` and omit the redundant wrapper
- **AND** only the animated wrapper SHALL add `(animated)`, based on the supplied text value

#### Scenario: Equal values share the row and other text values stay recoverable
- **GIVEN** a Misskey `:name:` used for both fields, or a text value that cannot be recovered from the reaction value and the Discord wrapper rule
- **WHEN** the catalog is rendered
- **THEN** the shared `:name:` SHALL appear once in its row
- **AND** the unrecoverable text value SHALL appear verbatim after ` | text: `, with the exact reaction value before the separator

#### Scenario: Group order and duplicate names survive
- **GIVEN** a catalog with interleaved categories and multiple entries with the same name and different IDs
- **WHEN** the catalog is rendered within budget
- **THEN** category groups SHALL appear in first-seen order and their rows SHALL retain source order, including both IDs
- **AND** a sole uncategorized group SHALL have no category heading

#### Scenario: Restrictions follow the row and reflect applicable flags
- **GIVEN** entries with sensitivity, nonempty role limits, both, or neither
- **WHEN** the catalog is rendered
- **THEN** the affected rows SHALL end with ` (reaction restricted: sensitive)`, ` (reaction restricted: role-restricted)` or ` (reaction restricted: sensitive, role-restricted)` as applicable
- **AND** `localOnly` and an empty role list alone SHALL produce no restriction annotation

#### Scenario: Reply budget admits a whole row with its overhead or omits it
- **GIVEN** a reply or lurk reply with budget remaining after mandatory content and conversation
- **WHEN** custom emoji rows are admitted
- **THEN** their admission SHALL charge the emitted section heading, legend, separators, category headings and complete rows with the existing token estimator
- **AND** a group that contributes no row SHALL have no heading
- **AND** if the catalog is empty or no row fits, the entire section SHALL be absent

#### Scenario: Spontaneous rendering shares the capped catalog
- **GIVEN** a spontaneous post with available custom emojis
- **WHEN** its prompt is rendered
- **THEN** `availableEmojis` SHALL carry the same compact section or an empty string
- **AND** catalogs in all prompt paths SHALL include at most 50 rows
- **AND** the shared catalog SHALL leave the spontaneous prohibition on reacting in effect
