# syntax=docker/dockerfile:1.19
# Placeholder OCI runtime for @hobo/runtime-oci private components on Kubernetes.
# The host supplies containerCommand (see host.ts); publish by digest after build.
FROM docker.io/library/busybox:1.38@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5
USER 1000:1000
STOPSIGNAL SIGTERM
CMD ["sleep", "infinity"]
