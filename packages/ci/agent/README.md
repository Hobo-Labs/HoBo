# HoBo CI agent core

The planner orders merge-queue entries and trials changes in a Git workspace. An integration supplies the queue, resolution engines and credential references. The [GitHub CI agent](../../providers/ci/queue-agent/README.md) connects these ports to a running relay.

Use `agentConfigBoundary` to register the integration’s supported engines, credential-reference format, protected paths and commit identity. Its parser applies the queue, resolution and budget limits before a worker can start a merge.
