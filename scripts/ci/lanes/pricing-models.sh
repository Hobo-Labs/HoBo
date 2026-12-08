#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
if ! [[ "$SHARD" =~ ^(0|[1-9]|1[0-5])$ && "$SHARD_TOTAL" =~ ^([1-9]|1[0-6])$ ]] || (( 10#$SHARD >= 10#$SHARD_TOTAL )); then
  echo "pricing-models requires a canonical shard index below a count from 1 to 16" >&2
  exit 1
fi
export HOBO_TLA_TOOLS="$LANE_TMP/tla2tools.jar"
export JAVA_TOOL_OPTIONS="-XX:ActiveProcessorCount=2 -Djava.io.tmpdir=\"$LANE_TMP\""
curl --fail --location --silent --show-error --retry 3 --max-time 60 \
  --output "$HOBO_TLA_TOOLS" \
  https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
models=(
  scripts/checks/iac-models.ts
  packages/economics/broker/model/check-catalog-pricing.mts
  packages/economics/broker/model/check-quoted-catalog.mts
  packages/economics/broker/model/check-yard-unpriced-quote.mts
  packages/economics/broker/model/check-yard-quote-enumeration.mts
  packages/economics/broker/model/check-yard-quote-search.mts
  packages/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts
  packages/providers/iac/alchemy/model/check-aws-rollout-strategy.mts
  packages/runtime/core/model/check-scheduler-outcome.mts
  packages/providers/runtime/rivet/model/check-scheduler-reservation.mts
  packages/providers/runtime/rivet/model/check-calendar-schedule.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts
  packages/providers/runtime/rivet/model/check-job-reservation.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts
  packages/providers/iac/alchemy/model/check-aws-vite.mts
  packages/providers/iac/alchemy/model/check-aws-static-schedule.mts
  scripts/checks/durable-topic-model.ts
  packages/runtime/core/model/check-topic-policy.mts
  packages/runtime/core/model/check-bindle-queue-host.mts
  packages/runtime/core/model/check-bindle-kv-grants.mts
  packages/runtime/core/model/check-bindle-kv-scope.mts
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
  packages/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts
  packages/core/control-plane/model/check-catalog-routing-disclosure.mts
  packages/manifest/provider/model/check-manifest-pricing-snapshot.mts
  packages/providers/cloud/cloudflare-yard/model/check-external-endpoint-binding.mts
  packages/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-external-pool.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-mixed-pool.mts
  packages/providers/iac/alchemy/model/check-aws-topic-component-routing.mts
  packages/providers/iac/alchemy/model/check-build-precedence.mts
  packages/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts
  packages/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts
  packages/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts
  packages/providers/iac/alchemy/model/check-container-ports.mts
  packages/providers/iac/alchemy/model/check-existing-external.mts
  packages/providers/iac/alchemy/model/check-external-admission.mts
  packages/providers/iac/alchemy/model/check-external-check-capacity.mts
  packages/providers/iac/alchemy/model/check-resource-lifecycle.mts
  packages/providers/iac/alchemy/model/check-runtime-effect-fence.mts
  packages/providers/iac/alchemy/model/check-stack-bindings.mts
  packages/providers/iac/alchemy/model/check-stack-inventory.mts
  packages/providers/iac/alchemy/model/check-topic-bus-partitions.mts
  packages/runtime/core/model/check-atomic-topic-bus.mts
  packages/runtime/core/model/check-bindle-external-scope.mts
  packages/runtime/core/model/check-bindle-job-grants.mts
  packages/runtime/core/model/check-bindle-schedule-grants.mts
  packages/runtime/core/model/check-job-wit-host.mts
  packages/runtime/core/model/check-messaging-operation-timer.mts
  packages/runtime/core/model/check-messaging-scope-startup.mts
  packages/runtime/core/model/check-notification-wit-host.mts
  packages/runtime/core/model/check-topic-host-composition.mts
  packages/runtime/core/model/check-websocket-admission.mts
  packages/runtime/core/model/check-websocket-callback-outcome.mts
  packages/runtime/core/model/check-websocket-close.mts
  packages/runtime/core/model/check-websocket-component-startup.mts
  packages/runtime/core/model/check-websocket-connect.mts
  packages/runtime/core/model/check-websocket-outbound-events.mts
  packages/runtime/core/model/check-websocket-sessions.mts
)
if [ "$SHARD" -eq 0 ]; then
  node --experimental-strip-types --test scripts/test/bounded-tlc.test.ts
fi
for i in "${!models[@]}"; do
  if (( i % SHARD_TOTAL == SHARD )); then
    node --experimental-strip-types "${models[i]}"
  fi
done
