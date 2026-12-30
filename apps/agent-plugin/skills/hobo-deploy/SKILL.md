---
name: hobo-deploy
description: Use HoBo's owner hand-off and secret-store session when deploying a HoBo service, including the hosted CI relay managed by HoBo CD.
license: MIT
compatibility: Agent Skills-compatible hosts (Claude Code, Cursor, Codex, and other skill hosts); the MCP server needs Node.js 22+ and a built plugin bundle (pnpm run agent-plugin:build in the HoBo checkout).
metadata:
  source: https://github.com/Hobo-Labs/HoBo
  plugin: hobo
---

# Deploying with HoBo

A Bindle is an application package. A Yard represents a cloud hosting
provider. Local hosting is the only exception. Use `hobo up` to deploy a
Bindle. For local deployments, `hobo up` sets up hosting automatically.
Use `hobo doctor` to diagnose hosting issues. Keep application names,
configuration and service graphs in the Bindle. Keep CLI commands,
provider selection, platform types and global flags application-independent.
Identify the Bindle and the selected Yard before starting. A direct container
launch cannot establish a successful HoBo deployment.

## Check the target and available connections

Use the [HoBo setup skill](../hobo-setup/SKILL.md) to discover tools. Only
check providers required by this operation and Yard. A local deployment
does not require Vercel.

1. Check the host's tool descriptions for the exact operation. Reuse a
   valid approval for that scope. Otherwise get the owner's permission to
   inspect the proposed connection for this target before calling it.
2. Use a read-only check to match the account, team, project or repository
   and environment. Use the private owner channel to confirm any new
   connection and intended action. Include the revision and any production
   effects in a deployment approval. Recheck if the identity or target
   changes. Read access alone cannot establish write access.
3. Use the approved tool for the supported step. If a capability is
   missing, offer HoBo's native flow for that step. Preserve other valid
   sessions. Never switch connections to get around a refusal.

A Vercel MCP project lookup and a Vercel CLI deployment use separate
credentials. Verify the deployment connection against the same team and
project. A GitHub MCP repository check cannot replace HoBo's signed App
identity or installation permissions. A store MCP can supply a private
binding only through a supported host integration that keeps values out
of model context. Never forward a token between clients.

## Private store workflow

When a step needs an owner store, reuse the owner's selection through
HoBo's private hand-off. For the CI relay, call `choose_secret_store` with
`family` set to `"ci"` and `cwd` set to the existing `apps/relay` project
root. For CD, use `"cd"` and the CD project root. Omit `reselect` and
verify each family separately even when HoBo can reuse the same sign-in.
Do not pick a provider because a token is present or create another
store because this host cannot open the selected one.

Store coordinates, project and vault identifiers, connection references, and
secrets are private to the owner. Never request them in conversation, echo them
in a result, put them in a command, or add them to the repository. The owner
supplies any necessary information directly to a verified secure HoBo owner
form that keeps it in the temporary owner session. Existing owner settings may be
read from outside the repository without returning their contents to the agent.
Never inspect or quote a store reference. If this host cannot render the
secure HoBo owner hand-off, report that capability gap; do not ask the owner
to paste identifiers or values as a workaround.

Before any MCP call, verify from host capability alone that the host exposes
HoBo MCP and can render a private owner ceremony (secure elicitation or
equivalent) for this step. Do not call any tool that can render an owner form
before that check. `choose_secret_store` must be the first MCP call in every
store workflow; do not treat a later status as retroactive proof. Call it before
capture, lifecycle, or any form-rendering tool, and proceed only when the
result documents a private owner ceremony the host can render and store choice
is supported. Treat
`status: secure-form-unavailable`, `reason: owner-setup-unavailable`, unknown
status, tool errors, and a missing tool as stop conditions — report the missing
secure hand-off and do not collect store identifiers in chat. After the owner
ceremony, verify the selection itself before any lifecycle or capture step:
proceed only when a privacy-verified HoBo result for the same `cwd` and
`family` confirms that the selected store is active in the temporary owner
session. An absent, ambiguous, stale, unknown, or otherwise unverifiable
selection is a stop condition. Never infer a selection from a completed form,
a successful tool call, an available token, or later lifecycle output. For
lifecycle and capture steps, verify without owner data that the connected
implementation keeps selections in the temporary owner session and excludes
private coordinates, identifiers, and references from agent-visible tool calls,
results, traces, and diagnostics. If that cannot be established, report the
missing secure hand-off.

For the hosted relay, HoBo CD delivers the selected Git commit to Vercel;
the Vercel project does not need a connected Git repository. Production of the
relay (`hobo ci deploy --target production`) and HoBo.CD
(`hobo cd up`) are prebuilt builds: HoBo bundles their store coordinates into
the build from the owner's store session and removes them afterwards. Never set
a coordinate as a Vercel variable. `hobo ci deploy` needs `--sha` and a
checkout at that commit: preview builds it once, and production promotes that
same build. The relay reads the CD deployment credential through the CI
owner session. Use the `ci` tool on the same MCP server and relay directory
as the picker. A headless runner must have an
authorized owner-store session or workload identity and owner-selected store
settings outside the repository. Report a missing session accurately.

## Set up missing identities through HoBo

Before treating a missing or unverified identity, store connection, or workload
session as a deployment blocker, run the relevant HoBo setup ceremony. Use
`hobo ci up --hand-off` for CI and `hobo cd up --hand-off` for CD; when a
deployment needs both, run both. Let the ceremony reuse existing connections,
set up or verify the identities it needs, and continue it through the owner
hand-off. A successful store-connection check alone does not establish that the
other family's identity or session is ready.

Do not replace the ceremony with instructions to create identities, tokens, or
stores by hand. If the ceremony needs the owner and this host cannot provide the
required secure hand-off, report that specific capability gap rather than
asking for identifiers or values. Do not claim setup completed until HoBo
reports completion. If the owner explicitly denies a provider approval, wait
for a new owner request before retrying that approval.

## Recover an existing GitHub App for the Bitwarden relay

Keep the canonical relay checkout and the selected store. Reopen an
approved pairing through the owner host. Check the connected provider
before continuing. If the host cannot open its state lock, restore access
to that same profile before concluding the session expired. Never discard
a saved selection to recover a GitHub or Vercel error.

Run the private owner deployment wizard for this path. A standalone access probe only returns a diagnosis. It cannot render recovery controls. Keep the wizard alive during GitHub setup and return to the pending step in the same owner session. Never require enabling Device Flow as a prerequisite for signing-key recovery. Verify the App slug
and production origin against the approved Yard before opening any GitHub
action. Keep the existing registration. The App creation hand-off below
applies only to new registrations.

| Observation | Next action |
| --- | --- |
| Signing key available | Verify the signed App identity, installation and repository permissions. Reuse verified entries. |
| Signing key missing or rejected | Check GitHub access in the wizard. Open the verified App settings for recovery after checking the installation. |
| GitHub returns `device_flow_disabled` | No code exists. Offer **Open GitHub App settings** for the verified owner and App. The App owner can check **Enable Device Flow** and save. Retry through the same wizard. If device flow is unavailable, offer signed verification in the private form. |
| GitHub rejects the client, redirect or grant configuration | Use **Open GitHub App settings**. **Recheck App settings** repeats discovery and identity validation before requesting a new code. Offer signed verification in the same form. |
| Expired or incorrect device code | Offer a new code or signed verification. Never retry an old code or renew without an owner action. |
| Device request issued | Show the user code and **Authorize on GitHub** in the private wizard. Keep the poller alive through provider selection and MFA. Honor slow-down and expiry. Never relay the device secret, callback, grant or token. |
| Installation missing, suspended or incomplete | Offer the matching installation, resume or permission action and recheck the approved repository. A device grant alone cannot prove signing authority. |
| Access denied, expired or temporarily unavailable | Respect denial. Offer a fresh request on expiry. Retry a transient check without replacing credentials. |
| Credential replacement requested | Collect only the selected or missing values in the private form. Review the exact replacement set, obtain approval, and verify readback. Keep previous signing keys until live verification succeeds. |
| Interrupted save | Read the store before retrying. Preserve matching entries. Resolve conflicting edits with the owner. |
| Store connected but relay unconfigured | Check the persistent HTTPS reader, project and workload binding. Confirm preview qualification, matching production builds and live readiness. Reconcile uncertain delivery against the journal before any replay. |

Verify the result after each owner action. An open browser tab, a local
MCP connection and a successful health check each prove only that step.
Keep OAuth, webhook and authenticated relay checks open until observed.

### Independent relay delivery

On `HOBO_OWNER_STORE_RECEIPT_MISSING` or a store picker result of
`receipt-missing`, preserve the original session and the pending write.
A provider approval proves neither persistence nor failure. Reopen the
same owner flow if HoBo confirms completion.

If the receipt cannot be recovered, check whether the managed owner host
offers independent delivery. The host must verify that its authorized
Bitwarden reader, GitHub App installation and Vercel project access are
independent of the held operation. A second login, an empty host or a
connector listing cannot establish this. If the host cannot verify
isolation, leave the write on hold and continue checks that need no
credentials.

Use the private owner dialog for the exact revision and each target.
Recheck the reader session, workload grant, binding and project. Stop on
any change. Promote only the build that qualified in preview. Verify
production readiness and authenticated MCP access separately. Record
the delivery outcome separately from the unresolved save.

## Running `hobo ci up` / `hobo cd up` for the owner

You are usually in a box the owner cannot reach (a remote managed session).
If the project HoBo MCP server is missing, check the project MCP registration
and its startup prerequisites before reporting it unavailable. In a fresh
checkout, install the workspace dependencies; the source server builds the
workspace packages it imports before it lists its tools (a cold build takes
about two minutes, inside the `MCP_TIMEOUT` the project settings give Claude
Code). Then use the host's supported MCP discovery or reload mechanism. A successful build or a listed
server does not establish that a private owner form is available or safe.
Never give the owner a `127.0.0.1`/`localhost` link, a port to forward, or a
tunnel to set up: they cannot complete those. A handed-off run serves
nothing in the box and nothing calls back into it. A privacy-verified hand-off
must route each owner step through a private form and let the run pick up the
owner's response. Do not relay private fields from a raw progress line.

**When the host can render the required secure form, every owner-facing line
gets a structured ask, never a question in prose.** A choice goes to a picker
the host renders, a value the run waits for to HoBo's secret capture. If an ask
does not complete (interrupted, the session restarted, the form closed),
issue it again as the first thing you do, before any other reply. Ending a
turn with a choice or credential still unasked is a failure when that form is
available; `pnpm run eval:hand-off-transcript <transcript>` (repo-only: it
runs from the HoBo checkout) checks it. If the
form is unavailable or fails the privacy check below, report that capability
gap; do not repeat an impossible ask or collect its fields in conversation.
Say "This host cannot provide a secure HoBo owner hand-off." when host
capability discovery confirms no private owner form.
`pnpm run eval:hand-off-transcript <transcript>` enforces structured asks with
default strict options; it accepts no operator flags that weaken that audit.
Verify the private owner channel as described above; a displayed form alone does not establish privacy.

1. Run `hobo <ci|cd> up --hand-off` through the **HoBo MCP server** (its
   `ci` or `cd` tool with `args: ["up", "--hand-off"]`) only when its
   owner channel has passed the privacy check above. Pass the target project
   directory as `cwd` to both the lifecycle tool and `choose_secret_store`;
   use the same `cwd` on every retry so the owner session stays scoped to that
   project. Run it again the same way after each owner step. If that
   channel is absent or unverified, stop at an owner step and report the
   missing secure hand-off. Do not run the lifecycle through a fallback
   channel or read its captured stdout/stderr.
2. On `HOBO_*_STORE_CHOICE` (the owner has not chosen a store): use the
   HoBo MCP server's **`choose_secret_store`** (`mcp__hobo__choose_secret_store`,
   `family` ci or cd, the same `cwd`, no store settings in its arguments)
   only when the connected implementation keeps the choice
   in the temporary owner session and excludes store coordinates from every
   agent-visible response. HoBo's implementation saves the owner's answer in
   their own HoBo settings, establishes the owner store session, and returns
   only the connection status. On `secure-form-unavailable`, or if
   that privacy cannot be established, report the missing secure hand-off and
   do not collect the choice's fields. A supported
   host shows the owner a picker of **Infisical**,
   **1Password** and **Bitwarden** and a secure owner form for its settings.
   The owner supplies the information directly to HoBo, never to the agent.
   If the host cannot render that form, or the HoBo server is not connected,
   report the missing secure hand-off instead of collecting identifiers in
   chat or command arguments. A host picker (`AskUserQuestion`) may ask for
   the store **alone**, one question; it cannot replace the secure form.
   After the form completes, run again. HoBo installs the store's CLI if
   needed and uses the owner's existing session or its secure sign-in flow.
   Never relay instructions to create identities or tokens by hand. The
   choice is always the owner's: never pick a store for them because its
   token is present. Never ask the owner to set environment variables, never
   send them to a terminal, and never ask them to create identities or
   tokens by hand. Ask nothing about the other stores.
3. On `HOBO_*_STORE_NEEDS_SIGN_IN` or `HOBO_*_BITWARDEN_NEEDS_API_KEY`
   naming the HoBo MCP route: the owner's store opens only with a sign-in the
   owner hands to the run (an Infisical access token, a 1Password Connect
   token, or a Bitwarden personal API key). A shell run has no owner channel
   to take it, so run the same lifecycle through the HoBo MCP server's `ci` or
   `cd` tool (step 4): HoBo's secret form takes the value straight to the
   waiting run, which holds it in memory only and never writes it to a file,
   the session's environment or a store of the agent's own. Never use
   `request_credential` or any other agent credential store for it: the
   repository's agent hooks deny it and `eval:hand-off-transcript` flags it.
   If no privacy-verified HoBo MCP form is available, report the missing
   secure hand-off. Do not relay a guide or raw steps from a refusal into chat.
4. **Through a privacy-verified HoBo MCP server, the run asks the owner itself.**
   A compatible `cd` or `ci` call shows each required step in a private
   form with its link inside it. A device grant must show the approval
   link and user code together. Call the lifecycle and wait. You must
   never relay a link, a code or a step in chat. While the call is open,
   never call `capture_secret` for
   a value the run is waiting on. If the call ends with
   `HOBO_OWNER_SIGN_IN` or `HOBO_CD_VERCEL_AWAITING_APPROVAL` (the owner
   closed a form), run the lifecycle again: the same form comes back.
   A form unanswered for 10 minutes (`HOBO_OWNER_FORM_WAIT_MS`) is
   withdrawn and the call ends the same way, so it never hangs. If the owner
   cannot see a privacy-verified form, report that capability gap; do not
   relay a dynamic link or value through chat. Never ask for a value in chat,
   and never use `request_credential`: it stores a key in the cloud
   environment, outside HoBo, and the repository's agent hooks deny it.
   On `HOBO_OWNER_CAPTURE`, when the lifecycle has returned and calls for a
   separate capture, use `capture_secret` once per requested name through a
   privacy-verified form. Its guide is shown directly to the owner; do not
   relay it through the agent. Run again when the captures are complete.
   A standard MCP elicitation form is for non-sensitive choices and
   confirmations only. Before invoking `capture_secret`, verify that the
   host can render HoBo's private MCP App. Use `channel: auto` with
   advertised MCP Apps support. Check for `channel: mcp-app` before
   directing the owner to the form. On `SECRET_CAPTURE_NO_OWNER_FORM` or an unverified
   channel, report that this host cannot collect the value. Never send
   the owner to a preview or the chat for a secret.
5. On `HOBO_OWNER_BITWARDEN_APPROVE` or `HOBO_*_BITWARDEN_ORGANIZATION`,
   the approval or organization choice must appear directly in a verified
   secure owner form. Never relay a private host, organization, or fingerprint
   phrase through chat. If the host cannot show the form, report the missing capability.
6. On `HOBO_OWNER_DEVICE` (cd), a verified secure owner form must present the approval
   link and code so the owner can approve from any device. The run completes
   the grant itself. If the host cannot show that form, report the missing
   secure hand-off instead of relaying dynamic fields.
7. When the run ends, report completion or its refusal code and applicable
   remediation, excluding any private coordinates or references. Never repeat
   private information from a diagnostic.

**Creating the GitHub App for the owner.** Continue `hobo ci up --hand-off`
through a privacy-verified HoBo MCP owner hand-off so the owner can approve the App and supply
any one-time code directly to the run. The standalone app-creation command is
not a substitute unless it supports this private owner channel. Never ask the
owner to send a code or an identifier to the agent, and never transfer one
through chat, command arguments, stdin, or a file. If the host cannot render
the secure hand-off, report that capability gap. Never point the owner at the
relay or any shared service for the App's code.

For a new GitHub App, the run may report `HOBO_CI_APP_NEEDS_OWNER` and
`HOBO_OWNER_SIGN_IN` with a `GITHUB_APP_CODE` capture. The one-time code must
stay in the privacy-verified owner channel. If the implementation cannot do
that, report the missing secure hand-off. Never route the code through a relay
or any shared service.

**At the owner's own terminal** (no `--hand-off`), the run opens its local
setup page (`HOBO_OWNER_PAGE`) in their browser. That page is for their own
machine only, never a remote box.

Never fetch or submit a page, approve a code, or read a secret yourself.
Secret variables in the agent's environment are ignored on purpose. Agents never
store secrets: no environment variables holding credentials or store settings,
no `.env` or local secret files, no GitHub Actions secrets or variables
(`gh secret set`, `gh variable set`), no `vercel env add`, and no credential
store of their own. Every credential is an `owner://<NAME>` entry in the
owner's store session; `env://<NAME>` locators are refused. This is the
repository rule (AGENTS.md, "Repository rules for every agent"), with no
exceptions.

## Reporting

Report the deployment outcome and verified checks. State any missing secure
owner hand-off or workload session. Never report store coordinates, project
or vault identifiers, connection references, tokens, or captured values.
