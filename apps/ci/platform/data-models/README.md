# Shared models

The station uses the [CI core runner order](../../../../packages/internal/ci/core/data-models/runner_route.cue)
and the [GitHub Actions provider constraints](../../../../packages/internal/providers/ci/gh-actions/data-models/ci_provider_rules.cue).
The station owns no separate persistence format.

[Protobuf](station.proto) describes the CLI export and [CUE](station.cue)
constrains its JSON representation.
