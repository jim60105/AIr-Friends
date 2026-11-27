# Spec Delta

## MODIFIED Requirements

### Requirement: Reaction Recipes Use the Platform Reaction Value

The `react-message` skill instructions SHALL use the first value in the selected custom emoji row as the exact platform-provided `--emoji` argument. Recipes SHALL exclude annotations and text markup from that argument and SHALL preserve direct Unicode-character usage.

#### Scenario: Static and animated Discord recipes use the same argument form
- **GIVEN** compact Discord rows for a static and an animated emoji
- **WHEN** the documented recipes are followed
- **THEN** `--emoji` SHALL receive the actual `name:id` from each selected row verbatim
- **AND** the argument SHALL exclude `(animated)`, any explicit text override and restriction annotations

#### Scenario: Misskey custom reaction stays literal
- **GIVEN** a Misskey `:name:` in the custom emoji catalog
- **WHEN** the documented Misskey recipe is followed
- **THEN** `--emoji` SHALL receive the actual `:name:` verbatim without converting it to Discord syntax

#### Scenario: Direct Unicode invocation needs no custom row
- **GIVEN** a standard Unicode emoji and no corresponding custom emoji row
- **WHEN** the Unicode reaction recipe is followed
- **THEN** `--emoji` SHALL receive the Unicode character itself

#### Scenario: Optional use does not delay text or bypass restrictions
- **WHEN** the recipe describes whether to use a reaction
- **THEN** the instructions SHALL retain optional use at most once and say to skip discovery rather than delay a planned text reply
- **AND** copying the supplied reaction value SHALL leave platform restrictions in force
