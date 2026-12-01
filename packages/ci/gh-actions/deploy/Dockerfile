# syntax=docker/dockerfile:1.19
# The release build records the resolved digest; operators should publish and deploy by digest.
FROM node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS base
ARG PNPM_VERSION=10.33.4
ARG TURBO_VERSION=2.11.10
ENV CI=1 TURBO_TELEMETRY_DISABLED=1
WORKDIR /build
RUN --mount=type=secret,id=proxy_ca \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    npm install --global "pnpm@${PNPM_VERSION}" "turbo@${TURBO_VERSION}" --ignore-scripts

FROM base AS prune
COPY . .
RUN turbo prune @hobo/ci-gh-actions --docker --out-dir /prune

FROM base AS build
COPY --from=prune /prune/json/ ./
RUN --mount=type=secret,id=proxy_ca \
    --mount=type=cache,id=hobo-ci-relay-pnpm-store,target=/pnpm-store \
    set -eu; \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm-store
COPY tsconfig.base.json ./
COPY --from=prune /prune/full/ ./
RUN --mount=type=cache,id=hobo-ci-relay-pnpm-store,target=/pnpm-store \
    --mount=type=cache,id=hobo-ci-relay-turbo,target=/turbo-cache \
    set -eu; \
    pnpm exec turbo run build --filter=@hobo/ci-gh-actions --cache-dir=/turbo-cache && \
    pnpm --filter @hobo/ci-gh-actions --store-dir /pnpm-store deploy --prod --offline --config.inject-workspace-packages=true /out && \
    sed -i 's/"prunedAt": ".*"/"prunedAt": "Thu, 01 Jan 1970 00:00:00 GMT"/' /out/node_modules/.modules.yaml && \
    rm -f /out/node_modules/.pnpm-workspace-state-v1.json && \
    mkdir -p /workspace-deps/node_modules/.pnpm && \
    mv /out/node_modules/.pnpm/@hobo+* /workspace-deps/node_modules/.pnpm/
RUN find /out /workspace-deps -path '*/node_modules/.pnpm/typescript@*' -prune -o -type f \
      \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \) \
      -exec rm -f {} +
RUN node --input-type=module <<'EOF'
import { createHash } from "node:crypto";
import { linkSync, lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
const firstCopy = new Map();
let linkedBytes = 0;
const walk = (directory) => {
  const entries = readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    if (!entry.isFile()) continue;
    const { mode, size } = lstatSync(path);
    if (size === 0) continue;
    const key = `${mode}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    const original = firstCopy.get(key);
    if (original === undefined) {
      firstCopy.set(key, path);
      continue;
    }
    unlinkSync(path);
    linkSync(original, path);
    linkedBytes += size;
  }
};
walk("/out/node_modules");
console.log(`hardlinked ${Math.round(linkedBytes / 2 ** 20)} MiB of identical files`);
EOF

FROM node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS runtime
ENV NODE_ENV=production HOBO_CI_HOST=0.0.0.0 HOBO_CI_PORT=8787 HOBO_CI_DB=/var/lib/hobo-ci/relay.sqlite
RUN command -v flock \
    && mkdir -p /var/lib/hobo-ci/git \
    && chown 1000:1000 /var/lib/hobo-ci /var/lib/hobo-ci/git
WORKDIR /app
COPY --link --from=build --chown=1000:1000 /out/node_modules /app/node_modules
COPY --link --from=build --chown=1000:1000 /workspace-deps/ /app/
COPY --link --from=build --chown=1000:1000 --exclude=node_modules /out /app
USER 1000:1000
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=4s --start-period=15s --retries=3 \
    CMD node -e 'fetch("http://127.0.0.1:8787/readyz",{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))'
ENTRYPOINT ["node", "--use-env-proxy", "dist/main.js"]
