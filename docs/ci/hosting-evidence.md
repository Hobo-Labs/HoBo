---
type: Evidence
title: "Hosting evidence observation"
description: "Read-only observations of secret-store access by the main-branch Actions identity."
tags: [hobo, ci, hosting, evidence]
---

# Hosting evidence observation

The manually dispatched `HoBo hosting evidence (read-only)` workflow reads
store coordinates only from the optional `secret_store_binding` dispatch input
(the same JSON as the owner's `HOBO_CI_SECRET_STORE_BINDING` store entry;
coordinates are never committed or stored in GitHub Actions secrets). When that
input is omitted, the run prints `unavailable`, succeeds, and names
`choose_secret_store` as the place to copy the binding from. When the input is
set, the observation checks whether the main-branch GitHub Actions identity can
list names in the relay's Infisical
folder. A claimed legacy binding may use the confined repair parser for this
read-only observation; that does not admit it to any real deploy command. Foreign, pending, or malformed
bindings return unavailable before any provider request. The workflow uses the
HoBo secret-store SDK and reports only a small allowlist
of key names. It may also read and report the public,
numeric GitHub App ID from that original folder; it never reports credentials.
After that, it reads the enrolled project's environment and folder metadata,
then lists names only in scopes exposed by that identity and accepted by the
provider. It makes at most one GitHub OIDC request, one Infisical login, one
project metadata read, 16 folder metadata reads, 17 names-only reads and one
App ID read. It does not adopt a deployment, create or modify a provider
resource, or contact the hosted relay.

Once the workflow is present on main, run it with:

```sh
gh workflow run hosting-evidence.yml --ref main
```

A successful observation proves only that the identity could list those names
in the reported folders at that moment. `scopeDiscovery` is `partial` or
`unavailable` when metadata or scope reads are refused or bounded. A name's
presence does not verify its value,
provider permissions, account quota, shared-IP capacity, or hosting budget.
The workflow reports CI and CD `can-deploy` as not evaluated; run those commands
with the actual enrolled hosting supervisor before deploying or testing the
relay. A dispatch with no `secret_store_binding` input succeeds with
`unavailable`. A dispatch with binding JSON that cannot be observed fails the job
without printing provider error bodies or credentials.
