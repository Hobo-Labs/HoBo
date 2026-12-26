# @hobo/fleet-connectivity PACT inventory

All external and package integration boundaries are exercised through
`@hobo/testing-contract-harness` consumer tests (`createMockProviderFromPact` /
`createPactFetch`, which passes each request's method, path, headers and body
to the mock) with inventory + provider verification gates.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| Package host surface (naming, policy, DNS, metering) | HoboConnectivity | ConnectivityHost | in-process HTTP-shaped | `pacts/connectivity-host.pact.json` / `consumer/connectivity-host.contract.test.ts` | `provider/connectivity-host.provider.test.ts` | host handler + pact mock | provider_verified |
| Cloudflare DNS API | HoboConnectivity | CloudflareDnsApi | HTTPS REST | `pacts/cloudflare-dns-api.pact.json` / `consumer/cloudflare-dns.contract.test.ts` | `provider/external-apis.provider.test.ts` | `createPactFetch` | provider_verified |
| Cloudflare TrafficRouting API | HoboConnectivity | CloudflareLoadBalancingApi | HTTPS REST | `pacts/traffic-routing-cloudflare.pact.json` / `consumer/traffic-routing-cloudflare.contract.test.ts` | `provider/external-apis.provider.test.ts` | `createPactFetch` | provider_verified |
| Vercel TrafficRouting API | HoboConnectivity | VercelTrafficRoutingApi | HTTPS REST | `pacts/traffic-routing-vercel.pact.json` / `consumer/traffic-routing-vercel.contract.test.ts`, `test/pure/vercel-traffic-routing.test.ts`, `test/pure/vercel-unmet-capabilities.test.ts` | `provider/external-apis.provider.test.ts` | `pactBackedTransport` (an empty-bodied answer the contract does not allow, a staged route answered without a version id, and the unrecorded `teamId` query stay hand-served) | provider_verified |
| Route53 DNS API | HoboConnectivity | Route53DnsApi | HTTPS REST + SigV4 | `pacts/route53-dns-api.pact.json` / `consumer/route53-dns.contract.test.ts` | `provider/external-apis.provider.test.ts` | `createPactFetch` | provider_verified |
| Tailscale control plane | HoboConnectivity | TailscaleControlApi | HTTPS REST | `pacts/tailscale-control-api.pact.json` / `consumer/tailscale-control.contract.test.ts` | `provider/external-apis.provider.test.ts` | `createPactFetch` | provider_verified |
| Netbird management | HoboConnectivity | NetbirdManagementApi | HTTPS REST | `pacts/netbird-management-api.pact.json` / `consumer/netbird-management.contract.test.ts`, `../test/overlay-join-credential.test.ts` | `provider/external-apis.provider.test.ts` | `createPactFetch`, `pactBackedTransport` | provider_verified |
| Stripe billing | HoboConnectivity | StripeBillingApi | HTTPS form REST | `pacts/stripe-billing-api.pact.json` / `consumer/stripe-billing.contract.test.ts` | `provider/external-apis.provider.test.ts` | `pactBackedTransport` | provider_verified |
| OPA policy evaluate | HoboConnectivity | OpaPolicyApi | HTTPS JSON | `pacts/opa-policy-api.pact.json` / `consumer/opa-policy.contract.test.ts` | `provider/external-apis.provider.test.ts` | `createPactFetch` | provider_verified |

## Notes

- Pure algorithms (SigV4 math, DPoP ES256, JWT-SVID claims, rego-lite parse) are still unit-tested under `test/pure/` for cryptographic correctness; they do **not** replace boundary contracts.
- The Tailscale and NetBird API client tests (`../test/pure/tailscale-api.test.ts`, `../test/pure/netbird-api.test.ts`) replay `pacts/tailscale-control-api.pact.json` and `pacts/netbird-management-api.pact.json` through `pactBackedTransport` with fidelity checks.
- `pacts/traffic-routing-cloudflare.pact.json` records Cloudflare's documented 0 to 1 range for origin weights and pool weights as `matchingRules.request.body` (`number` plus a regex over the value's text). The consumer test checks both the recorded bodies and every body the adapter sends against them with `helpers/pact-body-rules.ts`, which reads only `number` and `regex` matchers combined with `AND` and refuses anything else.
- `pacts/traffic-routing-cloudflare.pact.json` also records the two listings a route reads before it creates anything, and only pool creates whose name and description identify the route, so that an apply that failed part-way can find its own pools again. A create with the bare backend name matches nothing.
- All HTTP clients accept injectable `fetchImpl` and must be driven by PACT in consumer tests — no ad-hoc fetch stubs outside `createPactFetch`.
- The overlay credential minters' consumer pacts (Tailscale auth keys, NetBird setup keys) live with their tests in `../test/minters/pacts/` (`tailscale-auth-keys.pact.json`, `netbird-setup-keys.pact.json`), driven by `test/minters/minters.pact.test.ts`; the Tailscale and NetBird cases of `test/minters/minters.test.ts` replay `tailscale-auth-keys.pact.json` and `netbird-setup-keys.pact.json` through `pactBackedTransport` with fidelity checks. They are consumer-only until provider-recorded interactions are committed under `../test/minters/recorded/` (assumption A13; see the root `fleet-fallbacks.json`).
- The Cloudflare DNS, Route53, OPA, Cloudflare load-balancing and Vercel routing pacts are hand-authored from the providers' API references; no provider has verified them. `../test/cloudflare-dns-provider.test.ts`, `../test/pure/dns-unreadable-response.test.ts`, `../test/opa-policy-engine.test.ts`, `../test/pure/traffic-routing.test.ts` and `../test/pure/traffic-routing-platforms.test.ts` replay them through `pactBackedTransport` with fidelity checks.
