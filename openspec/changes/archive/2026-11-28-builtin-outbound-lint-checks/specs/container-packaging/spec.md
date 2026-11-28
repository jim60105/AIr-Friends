# Container Packaging Delta

## ADDED Requirements

### Requirement: Stock Image Packages Protected Outbound Checkers

The stock image SHALL install the three shipped outbound checker scripts and their converter assets under `/opt/air/outbound-lint`, protected from writes and replacement by the non-root runtime user.

#### Scenario: Stock image runs the default checks

- **GIVEN** the stock image with no outbound lint overrides, running as its non-root runtime user
- **WHEN** the daemon's outbound lint pipeline checks a clean draft
- **THEN** all three built-ins SHALL be available and the pipeline SHALL pass
- **AND** a draft rejected by a built-in SHALL produce the ordinary typed rejection without configuring an extra

#### Scenario: The runtime user cannot replace protected inputs

- **GIVEN** the image runs with deployment privileges
- **WHEN** the runtime user attempts to overwrite a protected script or asset, or replace its containing directory
- **THEN** the attempts SHALL fail
