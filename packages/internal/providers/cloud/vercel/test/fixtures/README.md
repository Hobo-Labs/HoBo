# Offline fixtures — sponsored project transfer

Sanitized response bodies shaped like the documented Vercel REST contract. Every
credential-looking value here is **obviously fake** (`FAKE-`, `example`,
`000000`) so a fixture can never be mistaken for a live secret and a leaked
fixture is worth nothing.

The documented success and refusal bodies of the transfer request, project
read and token revocation endpoints live in the hand-authored
[`contracts/provider-vercel-management-api.pact.json`](../../contracts/provider-vercel-management-api.pact.json),
which `test/management-api.test.ts` replays. The files here are the bodies no
pact serves.

| Fixture | Endpoint | Source |
|---|---|---|
| `transfer-request.expired.json` | `410` from the transfer endpoints, served under every status of the status-mapping table | [create-project-transfer-request](https://vercel.com/docs/rest-api/reference/endpoints/projects/create-project-transfer-request) (read 2026-08-08) |
| `resource-probe.prisma-postgres.json` | HoBo-side probe, not a Vercel endpoint | see `src/post-claim.ts` |

`resource-probe.prisma-postgres.json` is explicitly **not** a provider contract:
Vercel documents resource-transfer verify/accept on the *integration server*
side, so there is no claims-generator-side endpoint to mirror. The probe is a
HoBo port and this fixture is its shape.
