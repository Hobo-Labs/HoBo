# PAM control-plane pacts

`createRemoteTransport` speaks the HTTP APIs of two privileged-access control
planes. These pacts are hand-authored from each vendor's published API
reference. No provider has verified these pacts, and none of them is captured
traffic.

| Pact | Provider | Written from | Replayed by |
|------|----------|--------------|-------------|
| `boundary-controller-api.pact.json` (hand-authored) | `BoundaryControllerApi` | [Target service](https://developer.hashicorp.com/boundary/api-docs/target-service) `POST /v1/targets/{id}:authorize-session`, [Session service](https://developer.hashicorp.com/boundary/api-docs/session-service) `GET /v1/sessions/{id}` and `POST /v1/sessions/{id}:cancel`, the [controller OpenAPI document](https://github.com/hashicorp/boundary/blob/main/internal/gen/controller.swagger.json) | `test/pure/pam-remote-transport.test.ts`, `test/pam-gateway-adapters.test.ts`, `test/pam-revocation.model.test.ts` |
| `jumpserver-api.pact.json` (hand-authored) | `JumpServerApi` | [REST API authentication](https://docs.fit2cloud.com/jumpserver/dev/rest_api) and the connection-token endpoints JumpServer v4.10.22 serves at `/api/docs/`: `POST /api/v1/authentication/connection-token/` and `PATCH /api/v1/authentication/connection-token/{id}/expire/` | `test/pure/pam-remote-transport.test.ts` |

## What each control plane receives

- **Boundary** authorizes the caller's auth token on a target. The request
  body is empty: Boundary documents no subject, TTL or reason field, and the
  session lifetime comes from the target's configuration. The transport reads
  `session_id`, `authorization_token` and `expiration` from the response.
  Revocation reads the session for its `version` and cancels it at that
  version. A session Boundary reports `canceling` or `terminated` is
  `already-gone`. A 404 is `unknown`, since a wrong id, scope or route
  answers the same way.
- **JumpServer** creates a connection token for the asset with the `@INPUT`
  account, the subject as `input_username` and the `web_cli` connect method.
  The transport reads `id`, `value` and `date_expired` (JumpServer's
  `%Y/%m/%d %H:%M:%S %z` format, returned as ISO 8601). Revocation expires the
  token and counts only the documented 204 as revoked; a 404 is `unknown`.
- A response without an id or credential fails the authorization with
  `pam-remote-error`, since a session without an id cannot be revoked.
- Teleport's API is gRPC over mutual TLS
  ([API architecture](https://goteleport.com/docs/reference/architecture/api-architecture/)),
  so it has no HTTP transport here. A Teleport or native gateway given a
  `transport` refuses with `pam-transport-unsupported` and brokers sessions
  locally without one.

`revokeSession` returns a `RevocationOutcome` from `@hobo/core/revocation`
for the provider-issued id the authorization returned. The gateway's
`endSession` throws `revocation-unconfirmed` and keeps the session listed when
the outcome is `unknown`; `stop` ends every confirmed session, keeps the rest
and throws the same error. `test/pam-revocation.model.test.ts` runs
`fc.commands` over grant, revoke, a hidden session and a failed cancel. Each
grant gets its own replay of `boundary-controller-api.pact.json` and a distinct
synthetic session ID. Requests route by that ID and substitute the pact's
recorded example only while replaying; response IDs are translated back. The
lifecycle serves the terminated read once the cancel succeeds; a hidden
session is answered by the recorded 404, and a failed cancel by the recorded
cancel rewritten to a 500. It checks that no session leaves the gateway while
its replay still serves an active session; its negative control is a caller
that forgets a session after swallowing its revoke. Further negative controls
misroute a revoke to another granted session or an unknown provider ID;
unexpected routes fail the model even when the gateway retains the session.
The active and terminated states are controlled by the replay, not observed
from a real Boundary controller; the model does not verify provider behavior.

Each test replays these pacts through `pactBackedTransport` and fails if a
request matched no interaction or broke its recorded path, headers or body.
Server errors (`500`, `502`, `503`), a long failure body, an unreadable body,
an HTML success body and responses missing a documented field are served by
rewriting the pact's answer in the test, since the vendors document no such
responses.
