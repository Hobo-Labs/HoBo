#!/usr/bin/env bash
set -euo pipefail
export HOBO_DOCKER_LANE=1
export HOBO_TEST_POSTGRES_OCI=1
test -S /var/run/docker.sock
docker info >/dev/null
mise exec -- pnpm exec turbo run test --filter=@hobo/ci-gh-actions --output-logs=new-only --concurrency=100% -- \
  test/pinned-postgres-testcontainers.test.ts test/runner-host-live.test.ts
mise exec -- pnpm exec turbo run test --filter=@hobo/packs-postgres-oci --output-logs=new-only --concurrency=100% -- \
  test/container-conformance.test.ts

litestream_image=litestream/litestream:0.5@sha256:6b1f965e3f8d6bc6b8b6664f956526b340e10b5f7ae04dc2b51c9cbce097d1a1
nats_image=nats:2.12-alpine@sha256:b270f5e2428354c0335612694d7dd2fb588148e567a5757fdff325ef9c9332e6
k3s_image=rancher/k3s:v1.34.2-k3s1@sha256:331ec2db7e78a5ccc5da6a744003079045e0b0ecc35b7d1733b7185c5f48829e
pause_tag=rancher/mirrored-pause:3.6
pause_image=$pause_tag@sha256:74c4244427b7312c5b901fe0f67cbc53683d06f4f24c6faee65d4182bf0fa893
web_tag=busybox:1.37
web_digest=sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
nats_cli_image=natsio/nats-box:0.19.2@sha256:8031d190c7ee24081f3f27cc939fb647a1eeb29ebb5c60fef9b5b6c7a846d6a2
scratch=$(mktemp -d)
containers=()
finish() {
  for container in "${containers[@]}"; do
    docker rm --force --volumes "$container" >/dev/null || true
  done
  rm -rf "$scratch"
}
trap finish EXIT

litestream=$(timeout 120 docker create "$litestream_image")
containers+=("$litestream")
docker cp "$litestream:/usr/local/bin/litestream" "$scratch/litestream"
nats=$(timeout 120 docker run --detach --publish 127.0.0.1::4222 "$nats_image" -js)
containers+=("$nats")
timeout 120 docker run --rm --network "container:$nats" "$nats_cli_image" \
  sh -c 'until nats object add hobo; do sleep 1; done'
export HOBO_LITESTREAM_BIN="$scratch/litestream"
nats_address=$(docker port "$nats" 4222/tcp)
export HOBO_NATS_REPLICA_URL="nats://$nats_address/hobo"
mise exec -- pnpm exec turbo run build --filter=@hobo/patterns --output-logs=new-only --concurrency=100%
mise exec -- pnpm --filter @hobo/patterns exec vitest run --config ../../../../vitest.config.ts \
  test/litestream-pattern.test.ts

timeout 120 docker pull --quiet "$pause_image"
timeout 120 docker pull --quiet "$web_tag@$web_digest"
docker tag "$pause_image" "$pause_tag"
docker tag "$web_tag@$web_digest" "$web_tag"
k3s=$(timeout 180 docker run --detach --privileged --cgroupns=private --publish 127.0.0.1::6443 \
  --tmpfs /run --tmpfs /var/run --entrypoint sh "$k3s_image" -euc '
mkdir -p /var/lib/rancher/k3s/agent/etc/containerd
cat >/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl <<"TEMPLATE"
imports = ["/etc/containerd-lane.toml"]
{{ template "base" . }}
TEMPLATE
cat >/etc/containerd-lane.toml <<"CONFIG"
version = 3
[plugins."io.containerd.cri.v1.runtime"]
restrict_oom_score_adj = true
CONFIG
exec k3s "$@"
' k3s server --disable-cloud-controller --disable-helm-controller --tls-san=127.0.0.1 \
  --disable=coredns,local-storage,metrics-server,servicelb,traefik)
containers+=("$k3s")
timeout 90 docker exec "$k3s" sh -c \
  'until [ -f /run/flannel/subnet.env ] && kubectl get nodes 2>/dev/null | grep -q " Ready"; do sleep 1; done'
docker save "$pause_tag" "$web_tag" | docker exec --interactive "$k3s" ctr --namespace k8s.io images import -
docker exec "$k3s" ctr --namespace k8s.io images tag \
  "docker.io/library/$web_tag" "docker.io/library/busybox@$web_digest"
export HOBO_KUBERNETES_LIVE_KUBECONFIG="$scratch/kubeconfig"
export HOBO_KUBERNETES_LIVE_NAMESPACE=hobo-live-test
k3s_address=$(docker port "$k3s" 6443/tcp)
timeout 90 docker exec --interactive "$k3s" sh -eu -s -- \
  "$HOBO_KUBERNETES_LIVE_NAMESPACE" "https://$k3s_address" \
  >"$HOBO_KUBERNETES_LIVE_KUBECONFIG" <<'SETUP'
until kubectl get namespace default >/dev/null 2>&1; do sleep 1; done
{
  kubectl create namespace "$1"
  kubectl --namespace "$1" create serviceaccount resolver
  kubectl --namespace "$1" create role resolver --verb=get,create,patch,delete --resource=services,deployments.apps
  kubectl --namespace "$1" create role observer --verb=list --resource=pods
  kubectl --namespace "$1" create rolebinding resolver --role=resolver --serviceaccount="$1:resolver"
  kubectl --namespace "$1" create rolebinding observer --role=observer --serviceaccount="$1:resolver"
  kubectl config view --raw >/tmp/kubeconfig
  export KUBECONFIG=/tmp/kubeconfig
  kubectl config set-credentials resolver --token="$(kubectl --namespace "$1" create token resolver)"
  kubectl config set-context default --user=resolver
  kubectl config unset users.default
  kubectl config set-cluster default --server="$2"
} >&2
cat /tmp/kubeconfig
SETUP
mise exec -- pnpm exec turbo run build --filter=@hobo/cloud-kubernetes --output-logs=new-only --concurrency=100%
mise exec -- pnpm --filter @hobo/cloud-kubernetes exec vitest run test/resolvers-live.test.ts

cedar_image=permitio/cedar-agent@sha256:2a7713bce95220eb2ad870ba311f1ae8a4d6e607d13720747d75b96cb0c551ca
cedar=$(timeout 120 docker run --detach --publish 127.0.0.1::8180 "$cedar_image")
containers+=("$cedar")
cedar_address=$(docker port "$cedar" 8180/tcp)
export HOBO_CEDAR_AGENT_URL="http://$cedar_address"
curl --silent --show-error --output /dev/null --retry 30 --retry-delay 1 --retry-all-errors "$HOBO_CEDAR_AGENT_URL/v1/"
mise exec -- pnpm exec turbo run build --filter=@hobo/policy-cedar --output-logs=new-only --concurrency=100%
mise exec -- pnpm --filter @hobo/policy-cedar exec vitest run --config ../../../../../vitest.config.ts \
  test/cedar-agent-live.test.ts

opa_image=openpolicyagent/opa@sha256:c0814ce7811ecef8f1297a8e55774a1d5422e5c18b996b665acbc126124fab19
opa=$(timeout 120 docker run --detach --publish 127.0.0.1::8181 "$opa_image" \
  run --server --addr=0.0.0.0:8181)
containers+=("$opa")
opa_address=$(docker port "$opa" 8181/tcp)
export HOBO_OPA_URL="http://$opa_address"
curl --fail --silent --show-error --output /dev/null --retry 30 --retry-delay 1 --retry-all-errors "$HOBO_OPA_URL/health"
mise exec -- pnpm exec turbo run build --filter=@hobo/policy-opa --output-logs=new-only --concurrency=100%
mise exec -- pnpm --filter @hobo/policy-opa exec vitest run --config ../../../../../vitest.config.ts \
  test/opa-server-live.test.ts
