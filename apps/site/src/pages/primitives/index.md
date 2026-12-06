---
layout: ../../layouts/Docs.astro
title: Meet the primitives
description: "Bindle, App Kits, Camp, Yard, Junction, Station, Trail, and the resource catalog — the nouns HoBo is built from."
---

# Meet the primitives

HoBo’s vocabulary is small on purpose. Learn these nouns once; every guide and reference page reuses them.

## Topology & packaging

| Primitive | One-liner | Page |
|---|---|---|
| **Bindle** | Provider-agnostic packed app | [Bindles](/HoBo/primitives/bindles/) |
| **App Kit** | Bindle-declared app surface (`api`/`web`/…) | [App Kits](/HoBo/primitives/app-kits/) |
| **Camp** | Environment shape + runtime requirements | [Camps](/HoBo/primitives/camps/) |
| **Yard** | Provider implementation, primitive mappings and hosted Camps | [Yards](/HoBo/primitives/yards/) |
| **Junction** | Cross-yard federation | [Junctions](/HoBo/primitives/junctions/) |

## Control isolation & migration

| Primitive | One-liner | Page |
|---|---|---|
| **Station** | Hard isolation for a Conductor | [Stations](/HoBo/primitives/stations/) |
| **Trail** | App-owned continuous migration recipe | [Trails](/HoBo/primitives/trails/) |
| **Resources** | Catalog factories (App Kits + Infra Kits) | [Resource catalog](/HoBo/primitives/resources/) |

## Not primitives (but nearby)

| Term | Where it lives |
|---|---|
| Conductor / Broker | [Guide](/HoBo/primitives/stations/#the-conductor) |
| Gatekeeper | [Reference](/HoBo/reference/contracts/) |
| Harness | [Reference](/HoBo/reference/harness/) |
| Crew | [Crew](/HoBo/crew/) |

## Related

[Core concepts](/HoBo/guide/concepts/) · [Architecture](/HoBo/architecture/) · [Glossary](/HoBo/reference/glossary/)
