# Spec Delta

## MODIFIED Requirements

### Requirement: Reaction Recipes Use the Platform Reaction Value

The `react-message` skill instructions SHALL use the first value in the selected custom emoji row as the exact platform-provided `--emoji` argument. Recipes SHALL exclude row annotations and any separate text value and SHALL preserve direct Unicode-character usage.

#### Scenario: Discord custom reaction
- **GIVEN** compact Discord rows for a static and an animated emoji
- **WHEN** the documented recipes are followed
- **THEN** `--emoji` SHALL receive the actual `name:id` from each selected row verbatim
- **AND** the argument SHALL exclude `(animated)`, any explicit text override and restriction annotations

#### Scenario: Misskey custom reaction
- **GIVEN** a Misskey `:name:` in the custom emoji catalog
- **WHEN** the documented Misskey recipe is followed
- **THEN** `--emoji` SHALL receive the actual `:name:` verbatim without converting it to Discord syntax

#### Scenario: Unicode and restrictions remain intact
- **WHEN** the recipe describes Unicode reactions and restricted custom reactions
- **THEN** a Unicode reaction SHALL use the character itself without a corresponding custom emoji row
- **AND** the instructions SHALL retain optional use at most once and say to skip discovery rather than delay a planned text reply
- **AND** copying the supplied reaction value SHALL leave platform restrictions in force
