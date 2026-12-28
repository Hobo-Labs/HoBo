#!/usr/bin/env bash
set -euo pipefail

test "$(id -un)" = node
node -e 'process.exit(Number(process.versions.node.split(".")[0] !== "24"))'
python3 -c 'import sys; assert sys.version_info[:2] == (3, 12)'
mise --version
gh --version
docker compose version
docker buildx version
for _ in {1..30}; do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
pgrep -x dockerd >/dev/null
docker info --format 'Nested Docker {{.ServerVersion}} ({{.Driver}})'

context=$(mktemp -d)
trap 'rm -rf -- "$context"' EXIT
cc -static -x c -o "$context/probe" - <<'C'
#include <stdio.h>
int main(void) { return puts("nested Docker works") < 0; }
C
cat >"$context/Dockerfile" <<'DOCKER'
FROM scratch
COPY probe /probe
ENTRYPOINT ["/probe"]
DOCKER
image=$(docker build --quiet "$context")
result=$(docker run --rm "$image")
test "$result" = "nested Docker works"
printf '%s\n' "$result"
