#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
if [[ ! "$SHARD" =~ ^(0|[1-9][0-9]?)$ || ! "$SHARD_TOTAL" =~ ^[1-9][0-9]?$ ]] || (( SHARD >= SHARD_TOTAL )); then
  echo 'Invalid pricing-model shard' >&2
  exit 2
fi
models=(
  scripts/checks/iac-models.ts
  packages/economics/broker/model/check-catalog-pricing.mts
  packages/providers/iac/alchemy/model/check-runtime-effect-fence.mts
  packages/providers/iac/alchemy/model/check-resource-lifecycle.mts
  packages/core/control-plane/model/check-catalog-routing-disclosure.mts
  packages/economics/broker/model/check-quoted-catalog.mts
  packages/economics/broker/model/check-yard-unpriced-quote.mts
  packages/economics/broker/model/check-yard-quote-enumeration.mts
  packages/economics/broker/model/check-yard-quote-search.mts
  packages/manifest/provider/model/check-manifest-pricing-snapshot.mts
  packages/providers/iac/alchemy/model/check-aws-vite.mts
  packages/providers/iac/alchemy/model/check-aws-static-schedule.mts
  packages/providers/iac/alchemy/model/check-aws-calendar-schedule.mts
  packages/providers/iac/alchemy/model/check-aws-rollout-strategy.mts
  packages/providers/cloud/cloudflare-yard/model/check-notification-dispatch.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts
  packages/providers/iac/alchemy/model/check-topic-bus-partitions.mts
  packages/providers/iac/alchemy/model/check-existing-external.mts
  packages/providers/iac/alchemy/model/check-external-composition.mts
  packages/providers/iac/alchemy/model/check-binding-financial-coverage.mts
  packages/providers/iac/alchemy/model/check-binding-ownership.mts
  packages/providers/iac/alchemy/model/check-binding-financial-recheck.mts
  packages/providers/iac/alchemy/model/check-external-check-capacity.mts
  packages/providers/iac/alchemy/model/check-external-admission.mts
  packages/providers/cloud/cloudflare-yard/model/check-external-endpoint-binding.mts
  scripts/checks/durable-topic-model.ts
  packages/runtime/core/model/check-topic-policy.mts
  packages/runtime/core/model/check-scheduler-outcome.mts
  packages/runtime/core/model/check-websocket-sessions.mts
  packages/runtime/core/model/check-websocket-admission.mts
  packages/runtime/core/model/check-websocket-component-startup.mts
  packages/runtime/core/model/check-websocket-callback-outcome.mts
  packages/runtime/core/model/check-websocket-close.mts
  packages/runtime/core/model/check-websocket-connect.mts
  packages/runtime/core/model/check-websocket-outbound-events.mts
  packages/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts
  packages/runtime/core/model/check-job-wit-host.mts
  packages/runtime/core/model/check-bindle-job-grants.mts
  packages/runtime/core/model/check-bindle-schedule-grants.mts
  packages/runtime/core/model/check-messaging-scope-startup.mts
  packages/runtime/core/model/check-messaging-operation-timer.mts
  packages/providers/runtime/rivet/model/check-scheduler-reservation.mts
  packages/providers/runtime/rivet/model/check-rivet-calendar-schedule.mts
  packages/providers/runtime/rivet/model/check-calendar-schedule.mts
  packages/providers/runtime/rivet/model/check-job-reservation.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts
  packages/runtime/core/model/check-bindle-queue-host.mts
  packages/runtime/core/model/check-bindle-kv-grants.mts
  packages/runtime/core/model/check-bindle-kv-scope.mts
  packages/runtime/core/model/check-bindle-flag-scope.mts
  packages/providers/cloud/cloudflare-yard/model/check-flagship-targeting.mts
  packages/runtime/core/model/check-bindle-kv-startup.mts
  packages/runtime/core/model/check-bindle-storage-startup.mts
  packages/runtime/core/model/check-bindle-bucket-objects.mts
  packages/runtime/core/model/check-queue-input-outcome.mts
  packages/runtime/core/model/check-topic-interface-outcome.mts
  packages/runtime/core/model/check-object-wit-outcome.mts
  packages/runtime/core/model/check-bindle-kv-timer.mts
  packages/runtime/core/model/check-queue-grant-mapping.mts
  packages/runtime/core/model/check-queue-actor-capacity.mts
  packages/runtime/core/model/check-topic-provisioning.mts
  packages/core/kernel/model/check-job-submission.mts
  packages/data/core/model/check-atomic-document-engine.mts
  packages/data/sqlite/model/check-sqlite-document-executor.mts
  packages/data/sqlite/model/check-sqlite-authority-capacity.mts
  packages/data/core/model/check-document-record-scope.mts
  packages/data/core/model/check-bindle-document-grants.mts
  packages/runtime/core/model/check-topic-journal.mts
  packages/runtime/core/model/check-atomic-topic-journal.mts
  packages/runtime/core/model/check-atomic-topic-dead-letter.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts
  packages/core/kernel/model/check-messaging-settlement.mts
  packages/core/kernel/model/check-notification-submission.mts
  packages/providers/iac/alchemy/model/check-aws-crypto.mts
  packages/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts
  packages/providers/iac/alchemy/model/check-aws-job-dependency.mts
  packages/providers/iac/alchemy/model/check-aws-batch-job-source.mts
  packages/providers/iac/alchemy/model/check-aws-batch-job-sources.mts
  packages/providers/iac/alchemy/model/check-aws-http-job-binding.mts
  packages/providers/iac/alchemy/model/check-dependency-groups.mts
  packages/providers/iac/alchemy/model/check-aws-document-retry.mts
  packages/providers/iac/alchemy/model/check-aws-http-document-binding.mts
  packages/providers/iac/alchemy/model/check-aws-http-topic-binding.mts
  packages/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts
  packages/providers/iac/alchemy/model/check-aws-topic-component-routing.mts
  packages/runtime/core/model/check-topic-host-composition.mts
  packages/runtime/core/model/check-notification-wit-host.mts
  packages/providers/iac/alchemy/model/check-aws-source-revalidation.mts
  packages/providers/iac/alchemy/model/check-aws-graph-capture.mts
  packages/core/kernel/model/check-durable-queue.mts
  packages/core/kernel/model/check-atomic-queue-cas.mts
  packages/core/kernel/model/check-queue-compaction.mts
  packages/core/kernel/model/check-queue-reclamation.mts
  packages/core/kernel/model/check-queue-redrive.mts
  packages/core/kernel/model/check-queue-inspection.mts
  packages/core/kernel/model/check-queue-export.mts
  packages/core/kernel/model/check-queue-pagination.mts
  packages/core/kernel/model/check-queue-snapshot-time.mts
  packages/core/kernel/model/check-messaging-exhaustion.mts
  packages/providers/iac/alchemy/model/check-rivet-queue.mts
  packages/providers/iac/alchemy/model/check-rivet-kv.mts
  packages/providers/iac/alchemy/model/check-rivet-http-kv.mts
  packages/providers/iac/alchemy/model/check-rivet-http-queue.mts
  packages/providers/iac/alchemy/model/check-rivet-namespace.mts
  packages/providers/iac/alchemy/model/check-cloudflare-grants.mts
  packages/providers/iac/alchemy/model/check-http-ui-mapping.mts
  packages/providers/iac/alchemy/model/check-cloudflare-secret.mts
  packages/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts
  packages/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts
  packages/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts
  packages/providers/iac/alchemy/model/check-container-ports.mts
  packages/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts
)
commands=()
if [ "$SHARD" -eq 0 ]; then commands+=(scripts/test/model-check.test.ts); fi
for i in "${!models[@]}"; do
  if (( i % SHARD_TOTAL == SHARD )); then
    commands+=("${models[i]}")
  fi
done
if (( ${#commands[@]} == 0 )); then exit 0; fi

processors="$(nproc)"
workers="${HOBO_PRICING_MODEL_WORKERS:-$(( (processors + SHARD_TOTAL - 1) / SHARD_TOTAL ))}"
if [[ ! "$workers" =~ ^[1-9][0-9]?$ ]]; then exit 2; fi
run_pricing_model() {
  set -euo pipefail
  local checker="$1"
  temporary="$(mktemp -d "$LANE_TMP/model.XXXXXX")"
  trap 'rm -rf -- "$temporary"' EXIT
  export TMPDIR="$temporary"
  if [ "$checker" = scripts/test/model-check.test.ts ]; then
    node --experimental-strip-types --test "$checker"
  else
    node --experimental-strip-types "$checker"
  fi
}
export LANE_TMP
export -f run_pricing_model
printf '%s\0' "${commands[@]}" | xargs -0 -r -n 1 -P "$workers" bash -c "run_pricing_model \"\$1\"" pricing-model
