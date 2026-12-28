# Operate the Bitwarden owner host

Use one trusted Linux machine with systemd, a stable HTTPS origin and the
[existing owner profile](../../README.md#reuse-bitwarden-for-vercel-relay-delivery).
Keep the owner process running across terminal disconnects. A service restart
does not prove that a vault session or production grant is still valid.

## Installation

1. Match the existing non-root account, canonical relay directory, HoBo home,
   delivery journal and OS credential backend. Check for an active host before
   enabling the unit. Reconnect to it if present. The sample assumes account
   `hobo-owner` with home `/var/lib/hobo-owner`, Node 24 at `/usr/bin/node`
   and a verified checkout at `/srv/hobo`. Adjust the unit to the existing
   paths and user before installing. Keep the same absolute path across
   upgrades. Preserve any existing nondefault `HOBO_HOME` with a nonsecret
   service override and include its state directory in `ReadWritePaths`.
   Keep the home private (0700). Precreate the relay's private `.hobo`
   directory if needed. Keep program files read-only.
2. Build the CLI and relay at the same reviewed revision with their runtime
   dependencies. Verify the built service entry point, Node path and the
   account's access to its existing credential backend in a noninteractive
   service context. Never put client secrets, access tokens or vault contents
   in the unit, its environment, the binding or a deployment artifact.
3. Use a dedicated group `hobo-reader` shared only with the trusted local TLS
   proxy. Give the service read access to a root-managed, nonsecret
   `/etc/hobo-owner/binding.json`. Use the exact existing Vercel team and
   project metadata. Match the [Bitwarden binding](../../../relay/CONFIG-SERVICE.md#bitwarden-through-an-owner-operated-reader)
   with these fields only.

   | Field | Value |
   | --- | --- |
   | `kind` | `bitwarden-oidc` |
   | `endpoint` | Canonical HTTPS reader origin without path or trailing slash |
   | `vercelTeamId`, `vercelTeamSlug` | Vercel team ID and slug |
   | `vercelProjectId`, `vercelProjectName` | Relay project ID and name |
   | `environment` | `production` |

4. Install the reviewed unit as a system administrator from its directory.

   ```sh
   systemd-analyze verify hobo-owner.service
   install -o root -g root -m 0644 hobo-owner.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now hobo-owner.service
   systemctl is-active hobo-owner.service
   stat -c '%a %U %G %n' /run/hobo-owner /run/hobo-owner/*.sock
   ```

## Relay origin

At startup the host checks the reviewed production Yard and its Bitwarden
junction against the bound Vercel project. When the store omits
`HOBO_CI_PUBLIC_URL`, the reader supplies the production origin from that
Yard without writing to Bitwarden. An explicit conflicting URL fails
qualification. Keep the reviewed checkout read-only and restart the host
after a Yard change. Requalify production grants created before the host
included the origin in its profile or after changing that origin.

## Access and qualification

The runtime directory must be 0710. Fail closed on unexpected ownership or
permissions. Expose only the exact `GET /v1/hobo/relay-config` route on the
configured TLS origin through `/run/hobo-owner/reader.sock` (0660). Preserve
the authorization header. Reject other hosts, paths, methods and query
strings. Disable caching, request and response logging, buffering to disk,
tracing and automatic retries. An unauthenticated request must return no
configuration. Never send a test token to the proxy.

Only the owner account may connect a local MCP client to
`/run/hobo-owner/control.sock` (0600) using newline-delimited stdio framing.
Never proxy this socket. If the owner is signed out, reconnecting checks the saved Bitwarden selection
again before accepting commands. A live session stays in place. Reconnecting
does not dispatch a deployment. Inspect the existing
CI owner session with `doctor`. Check the selected Bitwarden store and run
`can-deploy` in the canonical relay directory. A missing session or unreadable
store requires reconciliation with the original profile and credential backend.
Each store locator read during startup and session restoration allows up to
three attempts for temporary failures. Permission errors stop the read
immediately. If the locator changes to a different provider, recovery stops
before opening the saved selection. Check the configured provider before
reconnecting. Do not start another login or switch providers automatically.

Use HoBo's prebuilt preview and promote the verified receipt through the same
owner session. Confirm the deployment record, expected serving revision,
readiness and an authenticated read-only MCP operation. Check that the staged
deployment cannot read the production configuration before authorization.

## Pair with a running owner

A trusted launcher embedding `startOwnerService` from `@hobo/cli/owner-host`
can call `await service.pair({ origin, port, revision, announce, signal })`
on the returned service handle. Use a private HTTPS pairing origin separate
from the public workload reader and a listener permitted by the host.
The sample systemd unit is socket-only and does not open a pairing server.
Only the service's canonical checkout, verified revision and existing
Bitwarden connection are eligible. The host can recover a newly saved
connection without restarting. Pairing still requires explicit approval.

For first use on an empty, trusted owner host, the launcher can explicitly
call `service.connectAndPair(options)` instead. Use the same private HTTPS
transport and pinned release. This operation refuses a configured locator,
saved selection or active reader. It will not replace or repair one.
The browser first asks permission to remember Bitwarden. The private
store chooser offers Bitwarden alone. HoBo seals the selection on this host
and closes the temporary setup session. Only the bound reader can reopen
the selection and proceed to a separate release review. If deployment is
declined, the approved store connection remains available for `service.pair`.
A restart still needs a valid session and a matching deployment grant.

Close the local MCP control client before pairing. Pairing and MCP control
are exclusive while the workload reader remains available. Cancelling the
request releases the control channel and retains the owner session. Call
`await service()` only for service shutdown.

## Recovery

Bitwarden setup, binding and runtime reads get up to three attempts when
the store throws a transient error, such as a connection reset or timeout
from the vault client. HoBo rechecks the selected session before each attempt.
Cancellation stops setup retries. Denials and missing entries do not trigger
a retry. This includes SDK errors that the Secrets Manager adapter reports
as denials.
A dropped verification read can repeat without repeating a write. If the
write result is uncertain, reconcile it in the private owner dialog.

If the host requires an outbound proxy, check its trusted CA and routing.
Node 24.19 supports `--use-env-proxy` when the operator already supplies
trusted proxy settings. Preserve local bypass rules and verify a relay
read before requesting another sign-in. Keep proxy credentials out of logs.

The unit keeps the completed deployment ID and authentication tag in
`/var/lib/hobo-owner-grants/production.json` with mode 0600. HoBo checks
the canonical project, selection revision, Bitwarden organization, project or
collection, credential source and Vercel binding before restoring the grant.
Keep this directory private. Never copy a receipt to a new account or roll
it back independently. A missing or unverified receipt leaves the reader
unavailable. Prefer the existing matching paired selection, then use the
existing Bitwarden locator if no pairing is active. HoBo does not start a
new login from the service. Workload tokens must be issued after service
startup, so request a fresh token after restart.

Stop new dispatches before maintenance. Check the journal for pending operations
and reconcile them with Vercel before retrying. Preserve the profile and journal.
After a crash or reboot check the service, socket permissions and owner session
again. Require the verified production grant to be restored or re-promote through
the approved delivery flow. Never infer a grant from an incoming request. If
recovery fails, restore the previous reviewed build and unit at the same paths,
reload systemd and repeat qualification. Keep the reader available until the
dependent relay has moved off it. For retirement revoke its access, remove the
proxy route and disable the unit with `systemctl disable --now hobo-owner.service`.
