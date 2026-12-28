# syntax=docker/dockerfile:1.19
# CI relay — runtime-only mise toolchain image with the staged hobo CLI running hobo ci serve.
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:local
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
ENV NODE_COMPILE_CACHE=/home/hobo/app/.node-compile-cache NODE_COMPILE_CACHE_PORTABLE=1
ENV NODE_ENV=production HOBO_HOME=/var/lib/hobo-ci/home
WORKDIR /srv/hobo-ci
USER root
RUN mkdir -p /var/lib/hobo-ci/home /srv/hobo-ci && chown 1000:1000 /var/lib/hobo-ci /var/lib/hobo-ci/home /srv/hobo-ci
COPY --chown=1000:1000 app /home/hobo/app
ENV PATH="/home/hobo/app/bin:/home/hobo/app/node_modules/.bin:${PATH}"
EXPOSE 8787
VOLUME ["/var/lib/hobo-ci"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo CI relay" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
HEALTHCHECK --interval=15s --timeout=4s --start-period=15s --retries=3 \
    CMD node -e 'fetch("http://127.0.0.1:8787/readyz",{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))'
STOPSIGNAL SIGTERM
ENTRYPOINT ["hobo", "ci", "serve"]
CMD ["--host", "0.0.0.0", "--port", "8787", "--db", "/var/lib/hobo-ci/relay.sqlite"]
