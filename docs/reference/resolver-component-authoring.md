---
type: Guide
title: "Authoring a hobo:resolver component"
description: "How to reach a platform HoBo has no in-tree resolver for: write a signed hobo:resolver@0.1.0 WASM component, declare its egress allowlist, credential binding and limits, pass the conformance kit, and register it, with no change to HoBo."
tags: [hobo, reference, cd, resolver, wasm, component, guide]
---

# Authoring a `hobo:resolver` component

HoBo.CD realizes every platform through a `ResourceResolver`
(ADR-0182 D6). Platforms with an
in-tree resolver need nothing from you. For any other platform, write an
out-of-tree **resolver component**: a WASM component exporting the
`hobo:resolver@0.1.0` world, hosted by `@hobo/cd-resolver-components` behind the
same `ResourceResolver` seam. The reconciler, the hosting-transition
coordinator and the resolver registry cannot tell it from an in-tree resolver.

There is no shell-script escape hatch. If the target is imperative (an SFTP
drop, an on-premises appliance), the component calls an **agent-local bridge
endpoint**, as the `sftp-static` reference component does, or the pipeline uses
a typed `RUNBOOK` hook.

The package reference, including every host guarantee, is
`packages/internal/cd/resolver-components/README.md`.

## What the host guarantees, so you don't have to

- **Signature.** Only bundles signed through `@hobo/registry` load. One
  signature covers the wasm bytes, the egress allowlist, the credential
  binding and the limits; widening any of them needs a new signature.
- **Egress.** Outbound `wasi:http` reaches only the hosts in the signed
  allowlist (exact host, port and path prefix; at most 32 hosts). IP
  literals, metadata endpoints, redirects and private addresses are refused;
  private addresses are allowed only in agent mode, for addresses the manifest
  declares as local.
- **Ownership.** The host calls `read` before every `reconcile` and `delete`,
  and refuses to change an existing resource it cannot prove this deployment
  created. The proof is the owner `read` returns, the recorded physical id, a
  physical id the operator imported, or a physical id that is exactly `hobo-`
  followed by the owner's name mark. The refusal is
  `RESOLVER_OWNERSHIP_UNPROVEN`.
- **Methods.** `read` and `instances` may send only GET and HEAD. A create may
  not send DELETE, and may send PUT or PATCH only to a URL that answered 404 or
  410 to a GET or HEAD earlier in the same `reconcile`, with the credential
  attached to both or to neither. Method-override headers are refused in every
  call. POST in a create is limited only by the allowlist, so keep its path
  prefixes narrow.
- **Secrets.** Credentials are attached **by the host**, from a
  `credentialRef`, only to hosts in the credential binding. The component never
  sees a secret: upstream responses are redacted before it reads them, and any
  injected value found in a request, log line or result (raw or encoded) fails
  the call with `component.secret-exfiltration`.
- **Limits.** 128 MiB memory, 30 s and 10⁹ fuel per call by default
  (`CD_DEFAULTS`). A manifest may lower these, never raise them past the cap.
- **Determinism.** Time comes from the injected clock; an instance is torn
  down after a trap and after every `reconcile` and `delete`, so keep no state
  in memory between calls.

## Steps

1. **Implement the guest.** Use `@hobo/cd-resolver-components/guest`
   (`defineResolverGuest`) against the WIT world
   (`packages/internal/cd/resolver-components/wit/resolver.wit`). Export `describe`,
   `reconcile`, `read`, `delete` and `instances`.
   - `reconcile` must converge and be idempotent: `create` or `adopt` the
     first time, `noop` afterwards. For an existing resource it must return
     the physical id the host proved; a replacement with a new id is refused.
   - `reconcile` receives the deployment's `owner`. If the provider can hold a
     tag, label or header, store it there.
   - `read` receives no owner, no recorded physical id and no observed outputs.
     Find the resource from `desired` and the logical id, report every existing
     resource that `reconcile` or `delete` would change, and return the owner
     the provider holds as `owner`, or `null`. Without a stored owner, a first
     create whose id was never recorded is refused on retry.
   - `delete` receives the physical id the host proved, and no owner.
   - Send unauthenticated calls with `send`. Send authenticated calls with
     `authorizedFetch(request, request.credentialRef)`; never build an
     `authorization` header yourself (the host drops it).
   - `read` reports only the attributes your resource class declares in
     `observe_fields`, secret-free and at most 16 KiB per resource. Those
     attributes feed drift detection and posture.
2. **Write the manifest** (`ResolverComponentManifestRecord`). Declare:
   - resource classes, with `retained_fields` (fields a target-side
     controller owns, such as replica counts, which are never drift),
     `observe_fields` and directives;
   - the exact egress hosts, and the subset that receives credentials;
   - limits, and the modes you support (`CONDUCTOR`, `AGENT`; only `AGENT` may
     list local addresses).
3. **Build.** Use the componentize recipe in
   `@hobo/cd-resolver-components/build`, then `buildResolverComponent` to stamp
   the wasm digest and produce the registry manifest and digest to sign. The
   real componentize-js lane is opt-in and fails closed when its toolchain is
   absent; the default lane emits contract-shaped bytes (see
   [live-provider-matrix.md](./live-provider-matrix.md) for honest scope).
4. **Sign** the registry digest with your identity issuer and ship
   `{ manifest, wasm, registry: { manifest, attestation } }`.
5. **Pass the conformance kit** (`@hobo/cd-resolver-components/conformance`,
   `runResolverComponentConformance`) against an upstream you supply. Its
   checks: `describe.matches-manifest`, `describe.deterministic`,
   `reconcile.converges`, `reconcile.idempotent`, `reconcile.updates`,
   `read.observes`, `observe.retained-not-drift`, `outputs.secret-free`,
   `egress.within-allowlist`, `credential.bound-hosts-only`,
   `ownership.foreign-refused`,
   `delete.removes`, `delete.idempotent` and `instances.typed`.
   `failedChecks(report)` lists what failed. `ownership.foreign-refused` acts
   as a second owner: it fails a component that sends anything but GET or HEAD
   for someone else's resource, or whose `read` copies the owner or physical id
   from its request.
6. **Register.** The Yard operator configures the publisher's verifier and
   adds the bundle; `componentResolvers` turns it into ordinary
   `ResourceResolver`s. Nothing in HoBo changes.

## Troubleshooting

Every failure except an ownership refusal carries a `component.*` code with a
remediation; the table is in
the [resolver components runbook](../runbooks/cd/resolver-components.md). The
codes you will meet while authoring:

| Code | Usual cause |
|---|---|
| `component.describe-mismatch` | `describe()` disagrees with the signed manifest: fix one and re-sign. |
| `component.egress-denied` | A call left the allowlist or followed a redirect, `read` or `instances` sent something other than GET or HEAD, or a header tried to override the method. |
| `RESOLVER_OWNERSHIP_UNPROVEN` (no `component.*` code) | `read` returned no proof for an existing resource, a create sent PUT or PATCH without a 404 first, or `reconcile` returned another physical id. |
| `component.output-unparseable`, `component.trap` | The guest broke the WIT contract or threw: run the conformance kit locally. |
| `component.fuel-exhausted`, `component.memory-exceeded`, `component.timeout` | Too much work in one call: paginate or stream smaller bodies. |
