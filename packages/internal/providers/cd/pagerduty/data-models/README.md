# PagerDuty data models

`pagerduty.proto` defines the adapter's configuration and `pagerduty.cue`
constrains it. Credentials appear only as `owner://` references. Run
`pnpm run codegen` after a change; it writes `../src/_generated/`.
