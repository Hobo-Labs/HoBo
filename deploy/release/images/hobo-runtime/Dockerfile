FROM docker.io/library/busybox:1.38@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5 AS busybox
FROM docker.io/library/busybox:1.38-musl@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c AS static-busybox
FROM scratch AS carrier
COPY --from=static-busybox /bin/busybox /bin/busybox
RUN ["/bin/busybox", "--install", "-s", "/bin"]
RUN ["/bin/mkdir", "-p", "/home/hobo"]
RUN ["/bin/chown", "1000:1000", "/home/hobo"]
COPY etc/passwd etc/group /etc/
ENV PATH=/bin

FROM gcr.io/distroless/cc-debian13@sha256:d3060f1f46d2e4b2e11b5dfc1244df4402ec9f3e3cc2ecca5eae6bd1ee76890a
COPY --from=busybox /bin/busybox /bin/busybox
RUN ["/bin/busybox", "--install", "-s", "/bin"]
RUN ["/bin/mkdir", "-p", "/home/hobo"]
RUN ["/bin/chown", "1000:1000", "/home/hobo"]
COPY etc/passwd etc/group /etc/
COPY node /usr/local/bin/node
ENV PATH=/usr/local/bin:/usr/bin:/bin
