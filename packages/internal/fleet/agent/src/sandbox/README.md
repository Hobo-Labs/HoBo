# Sandbox drivers

`sandboxDrivers({ cap, log })` builds this platform's candidates, runs each
one's self-test, and answers one driver per tier: the first candidate of that
tier whose self-test passed, none above `cap` (an `UNSPECIFIED` cap answers
none).

| Tier | Platform | Runtime | Status |
|---|---|---|---|
| `S1_CONTAINER`, `S2_USER_KERNEL` | Linux | gVisor `runsc` 20261026.0, provisioned by the agent (one runtime, one self-test, both tiers) | Built; O10 run rootful and rootless against it |
| `S1_CONTAINER` | Linux | an operator's host `crun` or `runc` (`HOBO_FLEET_SANDBOX_RUNTIME`), only with delegated cgroups | Built; opt-in, never taken from `PATH` |
| `S3_MICROVM` | Linux | Kata (`containerd-shim-kata-v2`) | Self-test fails closed (A11 fallback) |
| `S3_MICROVM` | macOS | Apple `container` | Self-test fails closed (A12 fallback) |

## The runtime is not a host prerequisite (D58)

- **Provisioning** (`runtime-provision.ts`). In order: an operator-configured
  host runtime path; the verified cache `<cache>/runsc/20261026.0/<arch>/`
  (its stamp records the pinned tarball SHA-512 and every unpacked file's
  SHA-512, re-checked each time; a stale or corrupt copy is removed); a
  download of
  `https://storage.googleapis.com/gvisor/releases/release/20261026.0/<arch>/gvisor.tar.bz2`
  (`x86_64` or `aarch64`), checked against the pinned SHA-512 before anything
  is unpacked, unpacked (`runsc` and `gvisor-bin/`, mode 0755) into a
  temporary sibling and renamed into place; else unavailable with a reason
  (`unsupported-arch`, `not-provisioned`, `download-failed`,
  `checksum-mismatch`, `unpack-failed`, `host-runtime-unusable`). Unpacking
  is in-process (`bunzip2.ts`, `tar.ts`): `tar -xjf` would also need a host
  `bzip2`, which minimal images lack.
- **Settings** (environment): `HOBO_FLEET_SANDBOX_CACHE` (default
  `~/.cache/hobo-fleet`, or `/var/lib/hobo-fleet` as root),
  `HOBO_FLEET_SANDBOX_DOWNLOAD=0` (cache only), `HOBO_FLEET_SANDBOX_RUNTIME`
  (an operator's host runtime).
- **Privilege** (`privilege.ts`). Rootful when the effective uid is 0;
  rootless when an unprivileged user namespace can be created (the kernel
  switches `user.max_user_namespaces`, `kernel.unprivileged_userns_clone`,
  `kernel.apparmor_restrict_unprivileged_userns` are read, then the
  provisioned `runsc do true` runs with a one-id mapping); otherwise nothing
  is advertised and `hobo_fleet_sandbox_unavailable` names
  `no-root-or-userns` and the kernel setting.
- **Limits** (`privilege.ts`, `oci-config.ts`). Delegated cgroups when the
  agent may create them (root on a writable hierarchy, or a user whose
  cgroup's parent is writable with `memory` and `pids` enabled); runsc is
  then tried with cgroups first and in sentry mode second. On a writable
  hierarchy, rootful runsc puts each workload and forwarder in a separate
  `/hobo-fleet-<container-id>` leaf. runsc removes the cgroups it created
  when a container stops. With a shared intermediate directory, removing
  the first pod can fail while another pod is still running. Rootless runsc
  uses the existing delegated parent. Sentry mode:
  `runsc --ignore-cgroups`; the pids limit is `RLIMIT_NPROC` (counted by the
  sentry, per sandbox) and the memory limit each process's `RLIMIT_AS`; disk
  stays bounded by the sized tmpfs work directories. runsc 20261026.0 has no
  user-settable sentry memory or CPU count: `--total-memory` and `--cpu-num`
  are `runsc boot` flags runsc derives from the sandbox cgroup only (and
  `--total-memory` only sizes what `/proc/meminfo` reports), so **the CPU
  limit is not enforced in sentry mode**. `RLIMIT_NPROC` applies in both
  modes; the host cgroup's pids limit is a backstop above it, since gVisor
  backs each sandbox process with a host stub process.
- **CLI**: `node --import ./scripts/lib/ts-loader.mts packages/internal/fleet/agent/src/cli/sandbox-provision.ts
  [--cache <dir>] [--probe]` provisions and probes with this same code and
  prints `{runtime, version, arch, digest, mode, cgroups, reason?}`; exit 0
  when a mode is available, 3 when not.
- **CI**: the `fleet-sandbox` lane (`scripts/ci/lanes/fleet-sandbox.sh`) runs
  the isolation suite below on real gVisor, rootless and as root, for every
  pull request that changes this package, and every night
  ([lanes](../../../../../../docs/ci/lanes.md#fleet-sandboxes-on-gvisor)).

## How a sandbox is built

- **Image.** `image.ts` pulls the order's image over the registry API
  (anonymous bearer token when asked), checks every manifest and layer digest
  (and a pinned `@sha256:` reference), unpacks layers in order with OCI
  whiteouts, and caches the root file system by manifest digest. It is
  mounted read-only into every sandbox made from it. When Docker Hub answers
  429 (anonymous pull limit), a request whose bytes are checked against a
  digest (every layer, and a manifest fetched by digest) is retried from
  `mirror.gcr.io` (`RATE_LIMIT_MIRRORS`); an unpinned tag never is.
  Before it clears an opaque directory or extracts a layer, `prepareLayer`
  passes every member through `resolveInside` from `@hobo/core/contained-path`
  and refuses the whole pull when one is absolute, has a `..` segment, a
  backslash or NUL, or sits under an earlier layer's symlink that leaves the
  root file system, or is a hardlink whose target does. Whiteouts
  (`.wh.<name>`) resolve the same way, so `.wh.`, `.wh..` and `.wh...` are
  refused. The runsc tarball extractor resolves its members the same way. An image is untrusted input, so it must not delete or write host
  files.
- **Configuration** (`oci-config.ts`, `seccomp.ts`): no capabilities in any
  set, `noNewPrivileges`, a seccomp profile refusing mount, namespace,
  module, keyring, tracing, BPF/perf, clock, reboot and swap calls (and
  namespace flags on `clone`; `clone3` answers `ENOSYS`; runsc loads it in
  the sentry with `--oci-seccomp`), pids, memory and CPU limits, a read-only
  root, tmpfs `/tmp`, `/run` and `/work`, no host mount except the declared
  read-only ones (and the Docker socket only when `hostDocker`), and new pid,
  ipc, uts, mount, network and cgroup namespaces.
- **Ids.** Rootless: a user namespace mapping the sandbox's root to the
  agent's user. Rootful under a host runtime (A10's fallback): the sandbox's
  ids map to `2147418112 + [0, 65536)`; the image cache is owned by that
  range, and declared mounts are idmapped. Rootful under runsc: no user
  namespace; the sentry, which runsc starts with no host capabilities to
  speak of in a minimal chroot, is the boundary, and the gofer serves host
  files as their real owners.
- **Pod and forwarder** (D58; no host namespace tool). Under runsc each sandbox is a
  pod: the forwarder (`forwarder.ts`) is its sandbox container and the
  workload a second container in it (CRI annotations
  `io.kubernetes.cri.container-type` / `io.kubernetes.cri.sandbox-id`), on the
  sentry's loopback-only network stack (`--network=none`). The workload's pid
  namespace is a child of the forwarder's, so it cannot see the forwarder.
  The forwarder's root file system is the host's `/`, read-only, for the
  libraries the host's node needs, plus the per-sandbox socket directory and
  the agent's own node, mounted at `/tmp/hobo-node`: when the agent is root
  the forwarder's user may not be able to reach node's directory (a version
  manager installs it under `/root`, mode 0700); it holds
  no capability, runs as `FORWARDER_HOST_UID` when the agent is root (0,
  the agent's own id, rootless), and connects to the agent's Unix sockets
  through runsc `--host-uds=open` (runsc's gofer connects as the caller's
  uid, so the socket directory belongs to that uid). Under a host runtime the
  forwarder joins the workload's network namespace (and, rootless, its user
  namespace) by `/proc/<pid>/ns/...` path. The forwarder runs attached, its
  runtime relaying standard input, and exits when that closes.
- **Network.** The forwarder listens on two loopback ports and pipes them to
  two Unix sockets in the sandbox's private host directory: the relay to the
  order's egress proxy and the control endpoint. `http_proxy`/`https_proxy`
  (both cases) always name the first port; `controlUrl` is
  `http://127.0.0.1:<second port>`. Ports are distinct across the agent's
  live sandboxes, so a second sandbox has no listener on another's control
  port and its proxy refuses loopback.
- **Control endpoint.** `POST <controlUrl>/fence` with an `ObservedAssignment`
  answers `{"allow":true|false}` (always 200) from the `fence` callback;
  unreadable facts and a throwing callback answer `false`. Proxy-aware clients
  send this request through the proxy port (busybox wget ignores `no_proxy`),
  so the relay hands an absolute-form request for the sandbox's own
  `controlUrl` to the control endpoint; through a proxy busybox sends its
  `--post-file` body with `GET`, which the endpoint accepts as the POST it is.
- **Secrets and standard input.** `writeSecret(path, bytes)` runs `sh -c
  'umask 077 && mkdir -p … && cat > "$1"'` with the bytes on standard input;
  `path` must be a plain absolute path under a writable directory (`/run`,
  `/tmp`, `/work`). Exec argv and environment go to the runtime in a 0600
  process file, never on a command line. Under runsc an exec given standard
  input runs as `sh -c 'cat | "$@"' hobo-stdin <argv…>`, since runsc hands it
  a host pipe that a program inside cannot reopen as `/dev/stdin`.
- **Lifecycle.** One `create` per order id (across the tiers of one
  runtime), nothing runs after `destroy`, `destroy` is idempotent and removes
  the workload, the forwarder, the sockets and, last, the sandbox's
  directory. If the runtime cannot remove a container, `destroy` rejects and
  the directory stays, so a later start can find the container. An exec whose
  signal is already aborted answers 130.
- **When an exec ends.** An exec answers when its command ends. A process the
  command left in the background may still hold its output, so once the
  runtime's `exec` has exited the driver waits only for 500 ms without output,
  5 s at most. An abort signals the command's process group inside the sandbox
  with `SIGTERM`, then `SIGKILL` after 5 s, and kills the runtime's `exec`
  itself 5 s later if it is still there. runsc writes the group's id with
  `--internal-pid-file` and signals it with `kill --pgid`; a host runtime
  writes it with `--pid-file`. Stopping only the runtime's `exec` does not
  stop the command under gVisor. A process that started its own session
  outlives the exec and ends with `destroy`.
- **Runtime command line** (`oci-runtime.ts`). Paths go to the runtime bound
  to their option (`--root=…`, `--bundle=…`, `--pid-file=…`, `--process=…`)
  and the container id after `--`, so a value starting with `-` is never read
  as a flag; `tar` gets absolute archive and target paths, and the S3 drivers
  look their binary up with `command -v -- "$1"`.
- **Self-test.** The runtime's `--version`, then a trial sandbox over the
  host's own read-only `/usr` (no image pull) with the full configuration and
  the forwarder, running `true`. A failure logs
  `hobo_fleet_sandbox_unavailable` with the tiers, runtime and reason.

## After an agent is killed

An agent that is killed hard, or loses power, cannot clean up after itself.
The next agent to start on that host does it, before its own self-test.

- **Whose is it.** Each agent keeps its sandboxes in its own directory,
  `<run>/agent-<id>`, and listens on the socket `alive` in it (`<run>` is
  `/run/hobo-fleet` as root, else `hobo-fleet-<uid>` in `XDG_RUNTIME_DIR` or
  the temporary directory). The kernel refuses a connection to that socket
  only when the agent is gone, so no pid or timestamp has to be trusted. (A
  child the agent was just forking can keep it open some milliseconds longer;
  a start in that moment leaves the directory to the next one.) The
  directory is called `starting-<id>` until the agent listens.
- **What is removed** (`recovery.ts`). A dead agent's directory is renamed to
  `dead-<id>`. Then, for each sandbox directory in it: the runtime processes
  that name the sandbox and the members of its cgroups are killed, and once
  none is left the cgroups, the runtime's state and finally the directory
  are removed. Sandbox names are 80 random bits, so an exact name is proof
  that HoBo made the resource.
- **What is left alone.** A live agent's directory, everything without such a
  name, and a directory whose agent cannot be proven dead (its socket file is
  missing). Nothing is deleted under a directory that still has a mount in it.
- **When it is interrupted.** The sandbox's directory is made first and
  removed last, so a recovery that is itself killed is finished by the next
  start. Several agents may recover at once.
- **When it fails.** A recovery that cannot finish in 15 s logs
  `hobo_fleet_sandbox_unavailable` with `component: "recovery"`, the
  directory and the reason. The agent starts anyway and the next start tries
  again.

Downloads follow the same rule. An image is unpacked in
`<cache>/images/work/agent-<id>` and the runtime in
`<cache>/runsc/work/agent-<id>`, then renamed into place. A starting agent
removes the ones whose agent is gone, so a killed download costs disk only
until the next start. Finished images and runtimes are never touched. The
trial of user namespaces keeps its state in `<run>/agent-<id>` too. Directories
named `*.partial-*`, `.download-*` or `.unpack-*` come from agents before this
layout and name no owner; delete them once no such agent runs.

Sandboxes left in `<run>/sandbox` by an agent from before this layout name no
owner. They are not removed; delete them once no such agent runs.

[`verify-fleet-sandbox-recovery`](../../../../../../.agents/skills/verify-fleet-sandbox-recovery/VERIFY.md)
checks these rules with a crash at every step.

Images must carry `sh`, `cat` (for `writeSecret` and the runsc stdin relay)
and `sleep` (the init process).

## Assumptions

- **A10** — tested here on both modes against the provisioned runsc: rootful
  (agent as root, delegated cgroup v1, then sentry mode) and rootless (an
  unprivileged user, no cgroup delegation, sentry mode). The rootful
  fallback stays possible and is kept in `fleet-fallbacks.json`.
- **A11** — Kata is not provisioned; its driver fails closed, because the
  forwarder reaches a container through its network's loopback, which a
  virtual machine does not share.
- **A12** — not tested, fallback taken: macOS devices provide no sandbox tier
  from this agent build.

## Tests

- `test/sandbox/drivers.test.ts`: `runSandboxConformance` for the runsc `S1`
  and `S2` drivers over a recording double of the runtime calls
  (`test/sandbox/recording-oci.ts`), the pod and forwarder wiring under runsc
  and a host runtime, the stdin relay, relay and fence routing, secrets,
  cleanup, self-test, the microVM drivers and tier selection.
- `test/sandbox/oci-runtime.test.ts`: the runtime command lines, and `exec`
  over real processes for both flavors: a background process that keeps the
  output open, an abort, and a command that ignores `SIGTERM`.
- `test/sandbox/runtime-provision.test.ts` (every provisioning branch, a real
  SHA-512 check of an embedded fixture tarball), `bunzip2.test.ts`,
  `privilege.test.ts`, `platform.test.ts` (candidates and settings),
  `oci-config.test.ts`, `image.test.ts`, `cli.test.ts`.
- `test/sandbox/recovery.test.ts`: recovery from every combination of
  leftovers beside a live agent and foreign resources, interrupted, repeated
  and concurrent recovery, and a real process killed with SIGKILL.
- `test/sandbox/cache-work.test.ts`: image and runtime downloads whose agent
  was killed with SIGKILL, removed by the next start and not before.
- `test/sandbox/isolation.integration.test.ts` (O10): the logic suite and
  `runSandboxIsolationProbe` against every driver `sandboxDrivers()` returns,
  with the runtime cache `HOBO_FLEET_SANDBOX_CACHE` names; fails when there is
  no `S1` driver. `killed-agent.ts` then kills an agent with SIGKILL at each
  step of a launch and while a job runs, and checks that the next start leaves
  no directory, state, cgroup or process of it, beside a live sandbox.
