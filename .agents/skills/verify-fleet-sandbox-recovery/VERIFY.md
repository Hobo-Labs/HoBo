---
name: verify-fleet-sandbox-recovery
description: Verify that a starting fleet agent reclaims everything a killed agent's sandboxes left, and nothing else, when changing the sandbox driver, agent directories or recovery.
---

# Fleet sandbox recovery

**Property:** When a start has finished recovery, nothing of an agent that was dead when that start began remains. Recovery never changes a live agent's sandbox or a resource HoBo did not create. This holds with a crash of any agent at any step, recovery included, and with several agents starting at once.

**Why:** An agent killed with SIGKILL cannot clean up. Its sandbox directory (with the job's environment), runtime state, cgroups and possibly its workload stay on the host.

**Review basis:** `6f0489e82f65b4445af8ee76814ddff06d7508ab` plus the change that added this check.

## Covered code

- `packages/internal/fleet/agent/src/sandbox/agent-directory.ts`: claiming an agent directory and telling a dead agent from a live one.
- `packages/internal/fleet/agent/src/sandbox/recovery.ts`: the order in which leftovers are removed.
- `packages/internal/fleet/agent/src/sandbox/oci-driver.ts`: `launch` makes the sandbox's directory before anything else, and `destroy` removes it last.
- `packages/internal/fleet/agent/test/sandbox/recovery.test.ts`: the same steps on a file system, with a real killed process.
- `packages/internal/fleet/agent/test/sandbox/cache-work.test.ts`: killed downloads in the shared cache.
- `packages/internal/fleet/agent/test/sandbox/killed-agent.ts`: agents killed at each step on the host's real runtime.

## Run

From the repository root:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-fleet-sandbox-recovery
pnpm --filter @hobo/fleet-agent exec vitest run --config ../../../../vitest.config.ts test/sandbox/recovery.test.ts
```

The `fleet-sandbox` lane runs the hard kills on real gVisor, rootless and as root.

## Model

`SandboxRecovery.tla` has three agents. Any of them can crash at any step and every one recovers when it starts; two of them also run sandboxes, one at a time. An agent claims a directory, listens on its socket and only then publishes it. A runtime process outlives its agent and can still make a workload, a cgroup and state. The model has 234,782 distinct states.

| Invariant | Meaning |
|---|---|
| `RecoveryLeavesNothing` | After a start's recovery, nothing of an agent dead at that start remains. |
| `LiveAgentsUntouched` | Recovery removes nothing of a running agent and never takes its directory. |
| `ForeignUntouched` | Resources HoBo did not create stay. |
| `EveryLeftoverHasItsRecord` | Whatever exists has its sandbox directory, so a later recovery can find it. |

`tests/model-mutations.mts` breaks the model in eight ways, such as publishing before listening, deleting the files first, or removing by kind instead of by owner. Each must give a counterexample to the invariant it names.

## Assumptions and gaps

- The kernel refuses a connection to a Unix socket exactly when no process listens on it, and a killed process stops listening. A child caught between `fork` and `exec` holds a copy of the socket for some milliseconds after its parent died. A start in that moment takes the dead agent for a live one and leaves it to the next start.
- Agents that share a run directory share a process namespace. An agent in another process namespace is seen as live through its socket, but its orphans cannot be signalled.
- Every kill and removal succeeds in the model. In the code, one that does not succeed within 15 s is logged, the directory stays and the next start tries again.
- Reading a process's command line and signalling it are two steps. A pid reused between them is not modelled.
- Leftovers of agents from before agent directories (`<run>/sandbox/hobo-*`) name no owner and are left alone.
- Image and runtime downloads use the same agent directories in the cache. They have files only, no processes, cgroups or state, so the model covers them; `test/sandbox/cache-work.test.ts` kills real ones.

## Keep in sync

Compare the covered code with the model's steps, their order included. Run the check and its mutations, and update the review basis only after checking the correspondence.
