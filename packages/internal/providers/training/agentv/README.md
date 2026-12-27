# @hobo/training-agentv

The [agentV](https://agentv.dev/) live-eval grader (ADR-0025 optional provider;
IMPL-003 live-eval slice). `createAgentVLiveEvalGrader` grades **stored** agent
trajectories without re-running the agent, Microsoft-Trace-style: agentV's
deterministic assertion runners (`equals` / `contains` / `icontains` / `regex` /
`is-json`) and caller-wired `custom` scorers grade the recorded root-span output
per metric, producing the reward vector the optimization loop consumes.

## Honest scope

Implemented: metric lowering onto `@agentv/core` assertion runners (pinned
exact — the `agentv` npm package is CLI-only), per-metric scoring, and the
`AgentVGrade` + core `TrajectoryReward` (`source: "live-eval"`) outputs that
`@hobo/training-pipeline`'s `aggregateEvalResults` folds into an `EvalResult`.
Per-metric scores are collected in order and built with `Object.fromEntries`.
LLM judging is deliberately not ambient: agentV `LlmGrader` judges enter only
through the `custom` escape hatch with caller-injected provider/keys —
secretless-first, no network calls of this package's own. A metric that
returns the verdict `skip` makes `grade()` throw instead of recording a reward
of 0. An `LlmGrader` over a model provider returns `skip` when the model is
unreachable or gives no readable score. Over an agent provider (such as Claude or
Codex) or a `graderTargetProvider`, agentV reports the same failures as an
ordinary `fail` with score 0, so a caller that wires one must turn them into
`skip` itself. The grader holds no
state and schedules nothing.

The root `pnpm-workspace.yaml` overrides `@agentv/core`'s `@github/copilot-sdk` and
`@openai/codex-sdk` dependencies to nothing. agentV loads them only for its
Copilot and Codex agent targets, which this grader never runs, so the install
skips both SDKs and their per-platform CLI binaries.

## Commands

```bash
pnpm --filter @hobo/training-agentv run build
pnpm --filter @hobo/training-agentv run typecheck
pnpm --filter @hobo/training-agentv run lint
pnpm --filter @hobo/training-agentv run test
```

`test` uses no network. `test:live` replays the Pact with an agentV `LlmGrader`
judge backed by a real model behind an OpenAI-compatible server, such as a local
llama.cpp server with an open-weights model. It needs no credential and fails
without `HOBO_TRAINING_LIVE_BASE_URL`; CI does not run it.

```bash
HOBO_TRAINING_LIVE_BASE_URL=http://127.0.0.1:8080/v1 \
HOBO_TRAINING_LIVE_MODEL=Qwen3.5-2B \
  pnpm --filter @hobo/training-agentv run test:live
```

## Parse, don't validate

`grade()` crosses one parser boundary: it re-parses even trusted callers with
core's `parseTrajectory` (a deep-frozen parsed `Trajectory` with CUE-mirrored,
ADR-0099 fail-closed invariants), and its outputs are frozen derived types —
the generated `AgentVGrade` and core `TrajectoryReward` messages — so consumers
of the reward never see raw grader DTOs. Parse, don't validate. Wire forms live
in `data-models/agent_v_grade.proto` with CUE constraints alongside.

## Position in the event architecture

The grader is a pure function over a stored trajectory; it hosts no actor and
appends nothing itself. In the platform loop, `RequestLiveEval` is the command;
each grade emits the `eval.Ran` fact (refusals ride `eval.GateFailed` via the
promotion gate); the Yard's eval actor owns grading cadence and calls this
grader; trajectories are read from and rewards/grades appended to the platform
event store, and the eval projection folds `eval.*` events into per-metric
score series for champion/challenger comparison.

## Testing

The package `typecheck` covers every file under `test/`.
