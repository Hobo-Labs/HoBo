# `sftp-static`

Publishes static files to an SFTP server through an **agent-local SFTP
bridge**: a small HTTPS service beside the agent, inside the target boundary,
that holds the SFTP key. The component runs in agent mode only and reaches
the bridge only at its registered loopback address (`local_addresses`); the
host attaches the bridge token from the agent-local credential store. This is
the decision-register R2 pattern for imperative targets — there is no
shell-script escape hatch.

- **Bridge API** (HTTPS; the host attaches the bearer token):

  | Request | Sends | Answers |
  | --- | --- | --- |
  | `GET /v1/files/<path>` | | 200 with `x-hobo-sha256`, `x-hobo-file-mode` and `x-hobo-resource-owner`, or 404 |
  | `PUT /v1/files/<path>` | the content and the same three headers | 2xx |
  | `DELETE /v1/files/<path>` | | 2xx or 404 |
  | `GET /v1/files?prefix=<path>` | | 200, JSON `[{ "path", "sha256" }]` |
  | `GET /v1/health` | | 200 |

- **Desired:** `remotePath` (absolute, no `..`), `content`, `digest`, optional
  `mode` (octal, default `0644`). Reconcile refuses when `digest` is not the
  sha256 of `content`.
- **Observe:** `mode`, `sha256`; retained: `mtime`.
- **Ownership:** every `PUT` sends the owner in `x-hobo-resource-owner`. The
  bridge must keep it with the file, return it on `GET`, and drop it when the
  file is deleted or changed by someone else. SFTP has no portable field for it,
  so the bridge keeps its own record. A bridge that does not return the header,
  and a file published without it, is proven only by the recorded physical id,
  `sftp:<remotePath>`. A file with neither proof is refused.
- **Manifest:** `sftpStaticManifest({ host, port, localAddresses })`.

## Runbook

- `RESOLVER_OWNERSHIP_UNPROVEN`: a file already exists at `remotePath` and this
  deployment did not record it. Remove the file, or use another path. With a
  bridge that does not return `x-hobo-resource-owner`, a first upload that
  stopped before its id was recorded gives the same refusal; update the bridge.
- `component.egress-denied` with `REBINDING`: the bridge host resolved
  outside its registered local addresses; fix the agent's hosts file or the
  manifest and re-sign.
- `component.manifest-invalid … not conductor`: the component was loaded in
  a conductor; it only runs in agent mode.
- `bridge answered 401`: the agent-local bridge token is wrong or expired.
