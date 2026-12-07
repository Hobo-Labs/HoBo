FROM docker.io/library/busybox:1.38@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4 AS busybox
FROM gcr.io/distroless/cc-debian13@sha256:2ff50a5ca32d33e00b1889977ea63e1baec14ae20cc6e0d4eb7559cf788934a0
COPY --from=busybox /bin/busybox /bin/busybox
RUN ["/bin/busybox", "--install", "-s", "/bin"]
RUN ["/bin/mkdir", "-p", "/home/hobo"]
RUN ["/bin/chown", "1000:1000", "/home/hobo"]
COPY etc/passwd etc/group /etc/
COPY node /usr/local/bin/node
ENV PATH=/usr/local/bin:/usr/bin:/bin
