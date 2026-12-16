# HoBo CI agent core

The planner orders merge-queue entries and trials changes in a Git workspace. An integration supplies the queue, resolution engines and credential references. The [GitHub CI agent](../../providers/ci/queue-agent/README.md) connects these ports to a running relay.

Use `agentConfigBoundary` to register the integration’s supported engines, credential-reference format, protected paths and commit identity. Its parser applies the queue, resolution and budget limits before a worker can start a merge.

## Advisory review

Pass the complete added lines for a pinned base and head to `reviewChanges` after policy filtering, redaction and excluding generated files. Supply a tool-free `ReviewRunner` with `REVIEW_INSTRUCTIONS` and cancel on head changes. Review never approves, merges or publishes. Recheck the head before displaying a result. Incomplete or ambiguous inputs, unverified citations and invalid answers cause abstention.

Supply unresolved IDs to suppress duplicates across rebases. IDs use repository, PR, path, category, line text and occurrence within the added lines. Retire a thread only after independently verifying the fix. Silence from a model cannot resolve it.

Use `summarizeReviewQuality` on independently adjudicated outcomes, including missed reference defects. Precision and recall stay null when no predictions or reference defects respectively are available.

## PR readiness

Use `assessReadiness` with the current queue observation, a complete diff from the immediate parent and scope policy from the trusted base. Specify the package root without a trailing slash and list required shared inputs explicitly. A missing parent, stale revision or incomplete diff requires evidence refresh. The output is one advisory summary per PR with the most urgent next step first. Queue age and prior reminder count are available for tracking latency and notification volume. No result authorizes a merge or changes the queue.
