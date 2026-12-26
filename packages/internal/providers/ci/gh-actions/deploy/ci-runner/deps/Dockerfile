# syntax=docker/dockerfile:1.19
ARG TOOLCHAIN_IMAGE=hobo-ci-worker:local

FROM ${TOOLCHAIN_IMAGE} AS fetch
USER root
RUN mkdir -p /pnpm-store /opt/actions-runner/_hobo_work/HoBo/HoBo /opt/hobo-deps /opt/hobo-deps-buckets \
  && chown -R 1000:1000 /pnpm-store /opt/actions-runner/_hobo_work /opt/hobo-deps /opt/hobo-deps-buckets
USER 1000:1000
WORKDIR /opt/actions-runner/_hobo_work/HoBo/HoBo
ENV pnpm_config_store_dir=/pnpm-store pnpm_config_package_import_method=hardlink
COPY --chown=1000:1000 --exclude=**/package.json --exclude=scripts/ci/deps-layer.mts --exclude=scripts/lib . .
COPY --chown=1000:1000 package.json ./
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
  if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
  pnpm fetch --frozen-lockfile --ignore-scripts \
  && tar -I "node scripts/ci/deps-layer-buckets.mts zstd" -cf /opt/hobo-deps-buckets/store.zst -C /pnpm-store . \
  && rm -rf node_modules /pnpm-store/*

FROM fetch AS install
ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}
WORKDIR /opt/actions-runner/_hobo_work/HoBo/HoBo
COPY --chown=1000:1000 . .
RUN --network=none \
  tar -I "node scripts/ci/deps-layer-buckets.mts zstd" -xf /opt/hobo-deps-buckets/store.zst -C /pnpm-store . \
  && rm /opt/hobo-deps-buckets/store.zst \
  && pnpm install --frozen-lockfile --offline --ignore-scripts \
  && pnpm rebuild @ast-grep/cli @bufbuild/buf esbuild protobufjs \
  && find . -type d -name node_modules -prune -exec sh -c \
    'set -e; for source do target="/opt/hobo-deps/${source#./}"; mkdir -p "$(dirname "$target")"; cp -al "$source" "$target"; rm -rf "$source"; done' sh {} + \
  && node --experimental-strip-types scripts/ci/deps-layer-buckets.mts partition \
    /opt/hobo-deps \
    /opt/hobo-deps-buckets \
  && if [ -f "$(pnpm cache path)/lockfile-verified.jsonl" ]; then \
    cp "$(pnpm cache path)/lockfile-verified.jsonl" /opt/hobo-deps/.hobo-ci-lockfile-verified.jsonl; \
  fi \
  && find /opt/hobo-deps /opt/hobo-deps-buckets \
    -exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} + \
  && rm -rf /pnpm-store/* \
  && for bucket in /opt/hobo-deps-buckets/*; do \
    tar --sort=name -I "node scripts/ci/deps-layer-buckets.mts zstd" -cf "$bucket.zst" -C "$bucket" . || exit 1; \
    rm -rf "$bucket" || exit 1; \
  done

FROM ${TOOLCHAIN_IMAGE} AS final
ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
  pnpm_config_store_dir=/pnpm-store \
  pnpm_config_package_import_method=copy
USER root
RUN install -d -o 1000 -g 1000 /opt/hobo-deps
# BEGIN GENERATED DEPS BUCKET LAYERS: scripts/ci/deps-layer-buckets.mts
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/00.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/01.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/02.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/03.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/04.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/05.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/06.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/07.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/08.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/09.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/10.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/11.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/12.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/13.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/14.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/15.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/16.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/17.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/18.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/19.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/20.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/21.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/22.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/23.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/24.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/25.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/26.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/27.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/28.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/29.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/30.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/31.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/32.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/33.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/34.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/35.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/36.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/37.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/38.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/39.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/40.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/41.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/42.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/43.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/44.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/45.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/46.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/47.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/48.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/49.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/50.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/51.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/52.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/53.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/54.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/55.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/56.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/57.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/58.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/59.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/60.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/61.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/62.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
RUN --network=none --mount=type=bind,source=scripts/ci/deps-layer-buckets.mts,target=/codec.mts \
  --mount=type=bind,from=install,source=/opt/hobo-deps-buckets/63.zst,target=/bucket.zst \
  tar -I "node /codec.mts zstd" -xf /bucket.zst -C /opt/hobo-deps .
# END GENERATED DEPS BUCKET LAYERS
COPY --from=install --chown=1000:1000 /opt/hobo-deps/ /opt/hobo-deps/
ARG DEPS_KEY
ARG TOOLCHAIN_VERSION
LABEL hobo.ci.deps-key=${DEPS_KEY} \
  hobo.ci.toolchain=${TOOLCHAIN_VERSION}
RUN printf '%s\n' "$DEPS_KEY" > /opt/hobo-deps/.hobo-ci-deps-key \
  && chown 1000:1000 /opt/hobo-deps/.hobo-ci-deps-key /opt/hobo-deps /opt/hobo-deps/node_modules /opt/hobo-deps/node_modules/.pnpm
USER 1000:1000
