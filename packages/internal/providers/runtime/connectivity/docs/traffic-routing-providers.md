# TrafficRouting offerings & custom providers

Portable multi-backend routing intent.
This document is the extension surface for built-in and custom providers.

## Offering catalog

| Offering | Meaning |
|---|---|
| `lb.lifecycle` | Create/update/delete LB + pools |
| `lb.weighted` | Weighted multi-backend |
| `lb.health` | Provider health checks drive steering |
| `lb.locality` | Steering by client geography or by measured latency |
| `edge.path` / `edge.header` / `edge.canary` | Edge L7 / deployment canary |
| `dns.weighted` / `dns.failover` | Yard DNS policy (ADR-0035) |
| `overlay.funnel` / `overlay.funnel.multi` | Funnel public tip (+ multi select) |
| `inprocess.weighted` | Station/control-plane weighted select |
| `driver.route-bind` | Deploy-driver route resource |
| `mesh.optional` | Opt-in k8s mesh only |
| `observe.health` / `observe.location` | Synthesis observations |
| `resiliency.edge` | Edge timeout/retry |

Core types: `TrafficRoutingProviderProfile`, `matchTrafficRoutingOfferings`,
`resolveTrafficRouting` in `@hobo/core`.

## Default fallback ladder

```text
1. Native primary (lb.*, edge.*)
2. DNS policy (dns.*)
3. Overlay Funnel (overlay.funnel*)
4. In-process (+ driver.route-bind)
5. mesh.optional only if explicitly registered
```

Negotiation: `prefer` → partial with `missing`/`fallbacks`; `require` → none + remediation.

## Per-cloud matrix (v1)

| Provider | Native offerings | Fallbacks |
|---|---|---|
| simple | `inprocess.weighted` | — |
| cloudflare | `lb.lifecycle`, `lb.weighted`, `lb.health`*, `observe.health`*, `lb.locality`† | dns → inprocess |
| vercel | `edge.canary`, `edge.path`, `edge.header` | inprocess |
| lakebed | `inprocess.weighted`, `driver.route-bind` | — |
| funnel | `overlay.funnel`, `overlay.funnel.multi`, `inprocess.weighted` | inprocess |
| aws/gcp/azure | declare `lb.*`, `dns.*`, `observe.health` (preview) + `inprocess.weighted` floor | inprocess |

\* health offerings when monitors/observations configured.
† only from `cloudflareTrafficRoutingProfile("geo-and-latency")`.

## Geography and latency rules

`weightStrategy: "geography"` and `weightStrategy: "latency"` are separate
requests. A geography rule names the areas each backend serves; a latency rule
names none, because the provider measures.

```ts
{
  backends: [us, eu],
  weightStrategy: "geography",
  geographies: [
    { areas: ["western-europe", "GB"], backendIds: ["eu", "us"] },
    { areas: ["US", "CA"], backendIds: ["us"] },
  ],
}
```

An area is a routing region (such as `western-europe`) or an ISO 3166-1
alpha-2 country code. A country takes precedence over its region, and each area
appears once. `backendIds` is the failover order. Other areas use all of the
rule's backends.

| Provider | `geography` | `latency` |
|---|---|---|
| cloudflare with `trafficSteering: "geo-and-latency"` | `geo` steering; failover within an area needs monitored pools | `dynamic_latency` steering, with monitored pools |
| cloudflare without it | Refused | Partial: weighted split |
| lakebed, vercel, funnel, simple | Unmet `weightStrategy:geography` | Unmet `weightStrategy:latency` |

Provider packages export `*_TRAFFIC_ROUTING_PROFILE` for Matching.

Built-in profiles: `BUILTIN_TRAFFIC_ROUTING_PROFILES` from `@hobo/fleet-connectivity`.

## Custom provider checklist

**Required**

1. Export a `TrafficRoutingProviderProfile` constant declaring the offerings (e.g. `AWS_TRAFFIC_ROUTING_PROFILE`)
2. `TrafficRoutingPort` with `apply` / `status` / `revoke?`
3. Honest `full | partial | none` + concrete `unmet`
4. Injectable transport for HTTP providers + Pact where applicable
5. No credentials in plans, notes, or metering

**If you claim…**

| Offering | Also implement |
|---|---|
| `lb.lifecycle` | Create/update/delete resources (not update-only stubs) |
| `lb.locality` | Geography and latency steering, each reported unmet when the account or its monitors cannot support it |
| `lb.health` / `observe.health` | Health observation source; feed Station via `applyRoutingObservations` |
| `overlay.funnel.multi` | Multi-backend selection + documented public-tip policy |
| `driver.route-bind` | Driver-program resource emission |

**Minimum provider (no native LB):** declare `inprocess.weighted` and compose
`createSimpleTrafficRouting()` (or equivalent).

## Resolution API

```ts
import {
  resolveTrafficRouting,
  type TrafficRoutingProviderProfile,
} from "@hobo/core";
import { BUILTIN_TRAFFIC_ROUTING_PROFILES } from "@hobo/fleet-connectivity";

const result = resolveTrafficRouting(BUILTIN_TRAFFIC_ROUTING_PROFILES, {
  features: ["lb.weighted", "lb.lifecycle"],
  negotiation: "prefer",
});
// result.kind === "resolved" → provider + strategy offerings
```
