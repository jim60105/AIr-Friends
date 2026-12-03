# Skills and Reply Delta

## MODIFIED Requirements

### Requirement: Reaction Recipes Use the Platform Reaction Value

The `react-message` recipes SHALL pass the exact platform reaction value to `--emoji`: the value following the final ` | react: ` separator without restriction annotations, or the lone value for an unrestricted shared row.

#### Scenario: Discord custom reaction
- **GIVEN** text-first catalog rows for static and animated Discord emoji
- **WHEN** the documented recipes are followed
- **THEN** `--emoji` SHALL receive each selected row's exact `name:id` without message markup or restriction annotations

#### Scenario: Misskey custom reaction
- **GIVEN** an unrestricted Misskey row with one shared `:name:` value
- **WHEN** the documented Misskey recipe is followed
- **THEN** `--emoji` SHALL receive that value verbatim without converting it to Discord syntax

#### Scenario: Unicode and restrictions remain intact
- **WHEN** the documented Unicode recipe is followed
- **THEN** `--emoji` SHALL receive the Unicode emoji itself without a corresponding custom emoji row
- **AND** the instructions SHALL retain optional use at most once and say to skip discovery rather than delay a planned text reply
- **AND** supplying the exact reaction value from a restricted row SHALL leave platform restrictions in force
