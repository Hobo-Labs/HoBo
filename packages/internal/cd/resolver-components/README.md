# `@hobo/cd-resolver-components`

Out-of-tree **`hobo:resolver` WASM components** behind the existing
`@hobo/core` `ResourceResolver` seam (ADR-0182: D6, I9, C12). Any
platform HoBo has no in-tree resolver for is reachable by a signed component,
with no change to HoBo: the reconciler, the hosting-transition coordinator and
the resolver registry see an ordinary `ResourceResolver`.

```ts
import {
  componentResolvers,
  createGuestModuleEngine,
  loadResolverComponent,
  verifyResolverComponentBundle,
} from "@hobo/cd-resolver-components";

const verified = await verifyResolverComponentBundle(bundle, registryVerifier);
const loaded = await loadResolverComponent(verified, {
  componentHost,            // ComponentHostPort (runtime-local / runtime-wasm)
  engine,                   // ResolverComponentEngine
  mode: "conductor",        // or "agent"
  resolveHost,              // DNS port (injected; never ambient)
  credentials,              // CredentialResolver where the reconciler runs
  telemetry,                // TelemetrySink
});
const resolvers: readonly ResourceResolver[] = componentResolvers({ components: [loaded] });
```

## What the host guarantees

| Guarantee | Where |
|---|---|
| Only bundles signed through `@hobo/registry` load; the registry manifest binds the component-manifest digest **and** the wasm digest, so one signature covers bytes, allowlist, credential binding and limits. No verifier is `bundle-unverified`, never a pass. | `src/bundle.ts` |
| Outbound `wasi:http` reaches only the signed allowlist (exact host, port, path prefix; at most 32 hosts). Relay-proof SSRF rules: no IP literals, no metadata endpoints by name or address, every resolved address checked, private ranges refused unless agent mode and the host's registered local addresses, no redirects. | `src/egress.ts` |
| Credentials are resolved and attached **by the host**, only for the call's own `credentialRef` and only to hosts in the signed credential binding. Host-owned headers (`authorization`, `cookie`, …) set by a component are dropped. | `src/runtime.ts` |
| A component never sees secret material: upstream responses are redacted before the component reads them, and every request, log line and result is scanned for the injected values in raw, base64/base64url (any alignment), hex, percent, JSON and reversed forms. A hit fails the call with `component.secret-exfiltration` and withholds the result. | `src/secrets.ts` |
| Limits: 128 MiB, 30 s, 10⁹ fuel per call (CD_DEFAULTS caps; a manifest may only lower them). Fuel and memory are charged at host-observable points, so a limit trips at the same point on every run; time is read from the injected clock at every boundary and backstopped by an injected timer. A trapped instance is torn down and the next call gets a fresh one; an outbound request whose host or credential was still resolving when the call timed out is never sent. | `src/limits.ts` |
| `describe()` runs once per (wasm digest, manifest digest) through a shared cache and must equal the signed manifest's classes. | `src/runtime.ts` |
| A component changes only what the deployment owns. The host calls `read` before every `reconcile` and `delete`; an existing resource must carry the request's `owner`, have the recorded physical id, or have a physical id listed in the request's `imports`, else the call fails with `RESOLVER_OWNERSHIP_UNPROVEN` before the component changes anything. Deleting something absent succeeds without a call. | `src/resolver.ts` |
| A component cannot copy its proof from the request. `read` gets no owner, no recorded physical id and no observed outputs; the host compares what `read` returns. Only `reconcile` gets the owner, and `delete` gets the id the host proved. The instance is discarded after both, so nothing it kept in memory reaches a later `read`. A `reconcile` of an existing resource must return the id that was proven. | `src/resolver.ts`, `src/runtime.ts` |
| During `read` and `instances` the host sends only GET and HEAD. During a create it sends no DELETE, and a PUT or PATCH only to a URL that answered 404 or 410 to a GET or HEAD earlier in the same `reconcile`, with the credential attached to both or to neither. `x-http-method-override`, `x-http-method` and `x-method-override` are refused in every call. | `src/runtime.ts` |
| Any denial during a call fails the call closed, even if the component swallowed the error. | `src/runtime.ts` |
| `read` attributes are trimmed to the class's `observe_fields` ∩ the Camp's `observe_fields`, bounded to 16 KiB and built from entries so a `__proto__` field stays data; retained fields (D22) are reported in `retained` and never as drift. | `src/resolver.ts` |
| Drift compares only keys the component reported as own properties of the observed attributes, so a desired key named like an `Object.prototype` member never matches an inherited value. | `src/resolver.ts` |

## Authoring a component

1. Implement the guest against `@hobo/cd-resolver-components/guest`
   (`defineResolverGuest`) and the WIT world in [`wit/resolver.wit`](wit/resolver.wit):
   `describe`, `reconcile`, `read`, `delete`, `instances`. `reconcile` must be
   convergent and idempotent (`create` first, `noop` after). `read` must find
   the resource from `desired` and the logical id, with GET and HEAD only,
   report every resource that `reconcile` or `delete` would change, and return
   the owner the provider holds for it as `owner`, or `null`. A `reconcile`
   that creates with PUT must first GET that URL and get a 404;
   unauthenticated calls go through `send`, authenticated ones through
   `authorizedFetch(request, request.credentialRef)` — never build an
   `authorization` header yourself.
2. Write the component manifest (`data-models/resolver_components.proto`,
   `ResolverComponentManifestRecord`; constraints in
   `data-models/resolver_components.cue`): resource classes with
   `retained_fields`/`observe_fields`/`directives`, the exact egress hosts,
   the credential-bound hosts, limits, and modes (`CONDUCTOR`, `AGENT`; only
   agent mode may list `local_addresses`).
3. Build with the componentize recipe (`@hobo/cd-resolver-components/build`):
   `componentizeResolver` (deterministic contract bytes) or
   `componentizeResolverReal`, then `buildResolverComponent`
   to stamp the wasm digest and get the registry manifest + digest to sign.
4. Sign the registry digest with your identity issuer (`codeVersion.digest`)
   and ship `{ manifest, wasm, registry: { manifest, attestation } }`.
5. Pass the conformance kit (`@hobo/cd-resolver-components/conformance`,
   `runResolverComponentConformance`) before registering.

Reference components: [`http-artifact-upload`](src/components/http-artifact-upload/README.md)
(generic PUT-to-endpoint plus health probe) and
[`sftp-static`](src/components/sftp-static/README.md) (agent-local SFTP
bridge — the R2 pattern for imperative targets; there is no shell-script
escape hatch).

## What ownership does not cover

- The host sees one resource per product, the one `read` reports. A component
  that changes a second remote object without reporting it is not stopped once
  the first is proven. Neither is one that hides an existing resource from
  `read`; the conformance check `ownership.foreign-refused` detects that.
- The host compares the values `read` returns, but cannot tell where they came
  from. A component written to deceive can store the owner somewhere during
  `reconcile` and report it later for a resource that does not carry it. Its
  signature is what vouches for that code.
- During a create, POST reaches any URL on the signed allowlist, because a
  collection URL names no resource. A POST that overwrites an existing resource
  is not stopped. Nor is a method override in a query parameter or a body, such
  as `_method=DELETE`. For PUT and PATCH the host trusts the 404: a component
  can cause one with request headers of its own, and some providers answer 404
  for a resource the credential may not see. List narrow path prefixes in the
  manifest to limit all of these.
- The id check on `reconcile` runs after the component's requests were sent. It
  keeps HoBo from recording another resource, but does not undo a change.
- Both reference components store the owner in the `x-hobo-resource-owner`
  header. On an endpoint that does not return it, the recorded physical id is
  the only proof. If a first upload lands there and the process stops before
  the id is recorded, the retry is refused unless the request's `imports` lists
  that id.
- A physical id proves the owner without a record only when it is exactly
  `hobo-` followed by `resourceOwnerNameMark(owner)` from `@hobo/core`. An id
  that merely contains the mark proves nothing, so the URL and path ids of the
  reference components never do.
- Another writer can act between the read and the change. Only
  `http-artifact-upload` guards a create against that, and only on an endpoint
  that honours `If-None-Match: *`.

## Engines

`ResolverComponentEngine` turns verified bytes into the lowered
`hobo:resolver/resolver` export table; every engine routes imports through the
component host's link table (`invokeLinkedImport`), which is where egress,
credentials and limits are enforced. The in-tree `createGuestModuleEngine`
binds a guest program to the exact wasm digest it was built into and runs it
in-process under the same lifted/lowered ABI. **Honest scope:** like
`@hobo/runtime-componentize`, the in-tree build lane emits contract-shaped bytes, not
a StarlingMonkey guest; an engine that executes real component bytes in
Wasmtime plugs in behind the same interface. Fuel is metered by the host at
boundaries; a Wasmtime engine adds instruction-level fuel on top.

## Parse, don't validate

Every untrusted input crosses one parser and becomes a parsed derived type:
the manifest document → `ComponentManifest` (`parseComponentManifest`, strict
protobuf JSON, CUE-equivalent bounds), the bundle → `VerifiedResolverComponent`
(constructible only by `verifyResolverComponentBundle`), every guest value →
the WIT types in `src/guest/types.ts` (`src/guest/abi.ts` lifters; an
out-of-contract value is `component.output-unparseable`), every request and
outcome → `parseResolveRequest`/`parseResolveOutcome` from `@hobo/core`, so the
core credential screen runs on both sides of every call. Wire records are the
generated types in `src/_generated/resolver_components_pb.ts`.

## Position in the event architecture

This package is a host library with no actor, no command handler and no event
store of its own. It is invoked by the CD reconciler (the per-Camp actor in
`@hobo/cd-core/reconcile`), which owns the command (apply a Delta), the event
store streams (`cd-camp-status-<id>`), and the projections and materialized
views built from them. Each invocation produces a secret-free
`ComponentInvocationRecord` (outcome, fuel, peak memory, egress calls,
denials) delivered to `onInvocation` for the reconciler to fold into its
observation events, and metric points to the `TelemetrySink`. The describe
cache is a content-addressed snapshot keyed by digests, so it is safe to share
and to rebuild; it is a read store only for `describe()` results, never for
provider state — provider state is always re-read (`read`), never cached.

## Telemetry

| Metric | Kind | Attributes |
|---|---|---|
| `hobo.resolver_component.invocations` | counter | id, operation, outcome |
| `hobo.resolver_component.duration` | histogram (ms) | id, operation, outcome |
| `hobo.resolver_component.fuel` | histogram | id, operation, outcome |
| `hobo.resolver_component.memory.peak` | histogram (By) | id, operation, outcome |
| `hobo.resolver_component.egress.calls` | counter | id, operation, outcome |
| `hobo.resolver_component.egress.denials` | counter | id, denial |

## Runbook

| Symptom (`componentCode`) | Meaning | Action |
|---|---|---|
| `component.bundle-unverified` | No registry verifier configured. | Configure the JWKS/issuer/audience for the publisher; never bypass. |
| `component.bundle-signature-failed` / `bundle-digest-mismatch` | Tampered bytes or manifest, foreign signer, or a widened allowlist that was not re-signed. | Quarantine the bundle; rebuild and re-sign from source. |
| `component.engine-unavailable` | No engine can run this wasm digest. | Register the guest program for the digest, or install the Wasmtime engine. |
| `component.describe-mismatch` | `describe()` disagrees with the signed manifest. | Fix the guest or the manifest; re-sign. |
| `component.egress-denied` | A call reached a host, port, path or address outside the allowlist, or a redirect; or `read` or `instances` sent something other than GET or HEAD; or a header tried to override the method. Denials are in the invocation record. | If the message names a method or header, fix the guest. If the host is legitimate, add the exact host to the manifest and re-sign; private/metadata addresses stay denied (agent mode + `local_addresses` for bridges). |
| `component.secret-exfiltration` | Injected material appeared in a request, log, result, or an upstream echo. | Treat as a security incident: quarantine the bundle, rotate the credential, audit the upstream. |
| `component.fuel-exhausted` / `memory-exceeded` / `timeout` | A limit tripped; the instance was torn down. | Reduce work per call (paginate, stream smaller bodies) or raise the manifest limit up to the CD_DEFAULTS cap and re-sign. |
| `component.credential-unavailable` | The locator did not resolve where the reconciler runs. | In agent mode the credential must be agent-local; check the agent's credential store. |
| `RESOLVER_OWNERSHIP_UNPROVEN` (core code, no `componentCode`) | The resource exists without proof that this deployment owns it, the component tried a change that a create does not allow, or `reconcile` returned another id than the proven one. | Use another name or path, or remove the resource yourself. If the message names a stopped request or two ids, fix the guest; in the second case also check the provider, because requests may have been sent. |
| `component.guest-rejected` | The provider refused the desired state. | Fix the desired state named in the message. |
| `component.output-unparseable` / `component.trap` | The component broke the WIT contract or threw. | Run the conformance kit locally; fix the guest. |

A call times out once the clock passes its deadline instant. Manifest lists
and reconcile output sort by UTF-16 code units through `compareCodeUnits`.

Folder READMEs: [`src/`](src/README.md), [`src/guest/`](src/guest/README.md),
[`src/build/`](src/build/README.md), [`src/conformance/`](src/conformance/README.md),
[`src/components/`](src/components/README.md).

## Testing

`pnpm --filter @hobo/cd-resolver-components test` runs the suite. The Vitest config finds
the shared SQLite provider setup (`test/setup/install-sqlite-provider.ts`)
through `repoPath` from `@hobo/repo-root`, so the path holds wherever the
package sits in the workspace.

The package `typecheck` covers every file under `test/`.


## Compiling the resolver world

The real builder checks the pinned ComponentizeJS toolchain and fails closed
when it is unavailable. For the packaged WIT it uses the compact, synchronous
QuickJS-NG runtime with ambient WASI stubbed. The resolver's
`wasi:http/outgoing-handler@0.2.0` defines a custom `send` operation that
conflicts with the runtime's built-in HTTP interface. During compilation only,
the builder gives that dependency a private name and updates static module
specifiers. It restores the published import name on the outer component and
checks the resulting world against a component generated from the packaged
WIT. The host still supplies both egress paths. Custom WIT and injected
compilers retain the generic builder.
