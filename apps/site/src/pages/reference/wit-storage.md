---
layout: ../../layouts/Docs.astro
title: WIT & storage
description: "The experimental hobo:storage@0.1.0 contract for component storage, which no host provides yet, and its relation to the default SQLite engine."
---

# WIT & storage

HoBo’s programmable surface is **WIT/WASM** (Component Model). TypeScript is the first reference language, not the only runtime. Storage for components is designed as a **host-supplied capability**, not “open a file path from guest code.”

## `hobo:storage@0.1.0`

**No HoBo host provides this interface yet.** The contract is defined and versioned as experimental, but a component that imports it cannot run on HoBo today. The rules below are what a host must meet.

| Rule | Detail |
|---|---|
| Surface | WIT capability that a host binds |
| Guest sees | Engine-neutral storage operations aligned with EventStore semantics |
| Guest must not see | SQL dialects, filesystem paths, driver pragmas |
| Host must provide | The interface, backed by an engine such as a SQLite partition |

There are no conformance tests for this interface yet, because there is no host to test.

## Why capability-shaped storage

1. **Move cheap** — swap host engine without rewriting app components.
2. **Deny-by-default sandbox** — WASM capability security is a structural isolation dimension.
3. **Air-gap friendly** — host can bind in-boundary storage only; no egress required for durability.

## Related WIT surfaces (experimental / evolving)

| Interface | Role |
|---|---|
| `hobo:storage` | Event/journal durability (contract only) |
| `hobo:secrets` | Residual secrets store bridge |
| Runtime WIT ports | Broader Camp capabilities as they stabilize |

Stability tags on port descriptors (`stable` | `preview` | `experimental`) apply — do not treat experimental WIT as frozen.

## Coupling to engines

SQLite is HoBo’s **default event store engine**, not the public portability boundary. Apps and components depend on ports/WIT; operators choose engines that pass the conformance suite.

## Build path

`hobo build` compiles services to wasm components with OCI fallback. Drift between declared contracts and generated artifacts fails closed.

## Related

[Capability map](/HoBo/reference/packages/) · [EventStore](/HoBo/reference/eventstore/) · [Architecture](/HoBo/architecture/) · [WASM guide](/HoBo/architecture/wasm/)
