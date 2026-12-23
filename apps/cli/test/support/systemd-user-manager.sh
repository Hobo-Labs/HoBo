#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" != "--inside" ]; then
  exec unshare --mount --propagation private bash "$0" --inside "$@"
fi
shift

mount -t cgroup2 cgroup2 /sys/fs/cgroup
mount -t tmpfs -o mode=755 tmpfs /run
mkdir -p /run/systemd/system
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
unset DBUS_SESSION_BUS_ADDRESS
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

group="/sys/fs/cgroup/hobo-user-manager-$$"
mkdir -p "$group/manager"
origin="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)"
(
  echo "$BASHPID" >"$group/manager/cgroup.procs"
  exec /lib/systemd/systemd --user --unit=basic.target
) &
manager=$!

finish() {
  systemctl --user exit || true
  wait "$manager" || true
  echo "$$" >"$origin/cgroup.procs" || true
  find "$group" -depth -type d -exec rmdir {} \;
}
trap finish EXIT

for _ in $(seq 100); do
  [ -S "$XDG_RUNTIME_DIR/systemd/private" ] && break
  sleep 0.1
done
systemctl --user is-system-running --wait
"$@"
