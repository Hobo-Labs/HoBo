# Manual relay recovery checks

These checks are only for developers in Codex Cloud. Use a trusted Linux checkout with Node 24, the repository toolchain and Chromium. Install workspace dependencies as usual, then build the CLI and relay from the same commit. The adapter uses the built private owner channel. Do not run it from unreviewed code or put this suite into CI or CD.

```sh
pnpm exec turbo run build --filter=./apps/cli --filter=./apps/relay --filter=./packages/internal/ui/connect
cd .codex/skills/hobo-relay-recovery
TMPDIR=/dev/shm node manual/adapter.mts
node --test manual/recovery.mts
```

Use a private temporary directory outside any Git worktree. The provider emulation constructs its own encrypted profiles, signed checkout fixtures and one-use grants. It must report zero sign-in prompts. Check both successful readback and response loss after a write. The recovery tests cover all ten-entry masks, crash recovery, cancellation, backoff and approval expiry.

For a missing Infisical entry, the fixture expects a metadata-only lookup with `viewSecretValue=false` in the relay folder. The same writer grant must establish that the entry is absent before creating it with `managed-by=hobo`. Revoking the grant clears those checks. A lost response must leave the write unresolved until readback, with no second create.

The manual harness can repair the hosted Infisical folder only with an existing matching token session, a trusted binding or authorized discovery, and an existing, scoped one-use writer grant. It must never issue replacement identities, collect a provider password, write to another store or substitute a deployment token for a configuration credential. Bitwarden installations require the separate continuously available, deployment-pinned owner host in the relay and CLI guides. This private portal does not publish a production reader.

A saved Bitwarden connection can verify the existing App and inspect the relay binding without a new approval. A valid `bitwarden-oidc` binding selects the Bitwarden junction. Delivery stays blocked with `HOBO_CI_RELAY_PROJECTION_REQUIRED` until the trusted reader can pin the deployment. A storage error leaves the existing connection intact for the next check. The adapter test exercises encrypted vault reads, permission failures and changes to the App during discovery.

A setup session belongs to the relay process that opened it. If the process loses that session and returns 404, the observer closes it and retries the read once with a fresh initialization. It checks the setup server name and the read-only status tool before calling it. A missing endpoint, a refusal or a second lost session leaves write access unknown. Keep the owner connection and delivery journal intact. The read retry never submits a form or dispatches a deployment.

## Workload access

The GitHub App uses its signing key in the shared store to mint short-lived installation tokens. GitHub App registration has no arbitrary secret vault. Keep CI and CD material in the shared store. Do not duplicate credentials into repository settings, Actions secrets or the browser. The CI connection uses the existing noninteractive store binding command. It binds workload trust to the approved release repository and environment. GitHub Actions and the Vercel runtime use their respective OIDC issuers to request short-lived access. A GitHub installation token alone grants neither a cloud identity nor write access to the store.

Changing the installation repository never changes those trust policies. Verify the approved repository, subject, audience and runtime reader separately. A missing binding requires the saved owner authority. A repair must verify the installation and reconcile the writer receipt before any release. An owner or installation change invalidates the check.

## Verify the private experience

Use the project UI SDK and the checked-in Connect stylesheet. Use the JSON Render registries for GitHub actions, pairing, private values and release approval. Render only allowlisted fields from trusted schema data. Keep answers out of the JSON Render tree and local storage. An encrypted channel can resume via a short-lived browser ticket. No authentication material belongs in a URL, screenshot or model context.

Install the manual dependencies into this ignored skill directory. Run from the same directory as above with the Codex CLI on PATH.

```sh
npm install --prefix . --no-save --no-package-lock --ignore-scripts --no-audit --no-fund @json-render/core@0.24.0 @json-render/react@0.24.0 react@19.2.3 react-dom@19.2.3 @openai/codex-sdk@0.178.0 emulate@0.14.0
node scripts/build.mts
../../../node_modules/.bin/tsc -p manual/tsconfig.json
node --test manual/sdk.mts
node manual/browser.mts
node --test manual/github-{discovery,journey,emulator}.mts
node manual/github-browser.mts
node manual/tests/github-plan.mts
(cd ../../.. && bash scripts/checks/state-machine.sh .codex/skills/hobo-relay-recovery/manual)
```

The SDK loads the skill in a disposable project and uses loopback Responses and MCP fixtures. It checks actual SDK tool events and runs the real controller against simulated observations. The fixture directs tool selection. It cannot establish what an arbitrary model would choose. The Chromium test runs the real service using a simulated proxy, scoped fake provider and synthetic values. It drops a handshake response and interrupts submission. Only an explicitly confirmed retry may reach the store. Verify the clipboard by pasting into a second tab. No live secrets or paid services are needed.

The GitHub emulator runs on loopback with generated keys, synthetic accounts and two private repositories. The inventory check adapts the emulator’s signed App metadata and repository selection to the public registration and viewer endpoints it lacks. An existing synthetic viewer can see both private repositories while the App covers only one. The real relay handler authenticates an existing installation and separately links an unbound installation through an emulated OAuth approval. It checks callback replay, administrator authority, reuse after handler reconstruction and denial outside the selected repository. The owner session expires at its deadline without another request to GitHub. No live installation or sign-in is involved.

Emulate 0.14.0 omits `target_id` from GitHub installation records. Discovery must reject the incomplete response. The manual test supplies just that field from a separate local owner lookup for positive discovery and exercises identity, scope and suspension changes against that response. The relay route and protected repository calls use unmodified emulator responses.

The Actions trust test uses a real emulator installation token and repository response. The emulator lacks the Actions OIDC customization endpoint, so the test supplies its subject template and three corrupt variants. The CLI resolves the approved repository through its App locator, checks the immutable repository and owner, and derives distinct protected writer and reader subjects and audiences. An unselected target cannot request a template. The test never sends the App token to an external identity provider.

## GitHub App setup

Use **Open GitHub App settings** to inspect **Private keys** under the
registration owner. For a personal registration, use the registering
account on GitHub even when an organization owns the repository.
**View installed Apps** checks a different setting, repository access.
The registration link alone cannot verify an installation or authorize
a deployment. Retain working keys until a replacement is verified. Use
the private owner dialog for key material, never chat or the inventory
panel.

An empty store alone cannot establish that a new App is needed. Check the
complete GitHub installation inventory before reviewing creation and again
when submitting it. A timeout, rate limit, partial listing or loss of store
access clears the review. Keep the session open for the next automatic check
or select **Check installation**. When a complete check returns no evidence of
the existing App, review the decision again. Never replay a stale creation
request. The InventoryReview model covers this interval before the durable
GitHub journey starts.

The approved checkout’s GitHub origin supplies the default. In the private preview, choose **Change repository** to set the GitHub account and repository. Leave the account type on **Auto** or require a personal or organization account. If the App is known, choose its name from the inventory or paste its GitHub App URL. **Save and check** saves only these names, account type, App owner and existing permission profile beside the private journal, then performs read-only discovery. No GitHub action starts from this button.

The internal preview alone can change the selection. Both tabs show the selected repository. The external tab rejects stale actions after an edit or host restart. The editor accepts an App slug or a canonical github.com/apps path, including the installation link. Only the slug is retained. Hosts, callback URLs and API endpoints cannot be overridden. The App owner defaults to the GitHub account on the form. If the installation includes organization runners, select that permission profile and provide its App link or short name. The editor focuses the first invalid field, restores the previous control on cancellation and announces the installation result on save.

The checkout, connected store, deployment policy and release revision stay fixed. Selecting another target clears previous review and installation evidence. Pending handoffs and unresolved receipts block switching. An inventory match can confirm repository access while the store is unavailable. Only a verified App and the matching account grant can authorize a deployment.

Bootstrap account, control tokens, App credentials and installation identifiers are never form fields. Pass `--existing-app` after the journal path when the owner reports an installation. That choice prevents a blank store from offering App creation. An empty store is insufficient evidence that an App is absent. Without that flag, a user who has checked for existing Apps can explicitly review and confirm new App creation on GitHub. There is no automatic authorization.

The server verifies saved App ownership, permissions and webhook before checking repository installation with a signed GitHub App request. A repository 404 needs a complete App inventory before installation is offered. A selected repository gap or suspension directs the owner to manage the verified installation. Denials and stale or conflicting records leave the installation unconfirmed. The optional inventory test transport is for an already-authorized inventory reader only. A Codex connector installation cannot stand in for the deployment App.

The preview sends the reviewed manifest directly to GitHub. Conversion requires both the browser cookie and GitHub state. An unresolved creation receipt survives restart and blocks another attempt. Reconcile against the original store and App before continuing. The relay links a verified installation only with an existing browser session or trusted bootstrap and confirmed GitHub administrator authority. The browser must use the same relay account as the project. Configuration writes and deployment require a matching saved account grant with repository installation access and policy read scope. Linking a session grants no permission to rewrite that policy. A missing connection never starts a sign-in. Keep the private preview open during the GitHub handoff. It rechecks the actual installation and existing account link independently.

The TypeScript planner is compared with every finite input of the TLA+ model. TLC checks safety and eventual settlement under weak fairness for one reviewed journey. The model assumes accurate observations and a durable receipt. The seeded traces and mutation controls exercise those assumptions separately. Browser fixtures emulate GitHub, validate the real callback redirect, then navigate to its checked destination. They do not prove live permissions. This manual harness adds no protocol, CUE schema or public contract. The existing relay setup MCP pact and production preflight remain authoritative for deployment.

The private host checks repository access even when the owner store is unavailable or a reported App has partial records. Without an explicit App name, it looks up the public `hobo-ci` registration and verifies its relay homepage. It matches the slug, numeric App ID and available client ID against current installations for the repository owner. A selected-repository installation must include the same repository name, immutable ID and owner. Only the matching installation needs a repository lookup. Suspended or restricted installations block duplicate creation. An explicit App name or registering account constrains discovery. For a private custom App without a public registration, discovery requires an explicitly selected name and proof of repository access. If a registering account was specified, it also requires a verified registration.

The host uses the existing Cloud GitHub connection on read-only API requests. If the organization inventory is restricted, the visible user installations can confirm repository coverage. No visible match leaves the installation unconfirmed. The Codex connector is excluded from the choices. This check grants no deployment permissions.

A personal account may register the App for an organization repository. The editor separates the registering account from the repository owner. Earlier pull requests can identify a registration whose homepage matches the relay. They never prove current access or enable deployment. The optional organization runner profile verifies the exact existing permission set and cannot request more permissions. Missing public App identifiers can be resolved from a selected registration only after signing with the saved key, verifying the webhook and checking the installation and account policy. Credentials are never reconstructed from public data.

## Wake recovery

A saved preview port can outlive its listener. Before launch, check the service command, checkout, dependency links, owner profile and journal from the preview sandbox. Keep the command, trusted release, private home, state and journal on persistent storage. A temporary build directory is safe only when the launcher can recreate it at the same canonical path from a verified release on every cold start. Reject a changed checkout or an unverified archive. Never copy a sign-in to another project.

Run `node manual/wake.mts` from the built skill in Codex Cloud with a writable `/workspace/work`. Three isolated processes use a synthetic credential and a private fixture directory. Between processes the test removes and recreates the project directory. It checks the selected repository, owner scope, revocation and protection against repeating an unresolved deployment. It never contacts a store. Keep this check out of CI and CD.

For a manual cold start, keep the production journal intact. Use an isolated release copy with no active session. Recreate disposable build files, restart through the same launcher and verify both preview routes, the controller state and a read-only recovery check. A listening port alone does not establish persistence.

## Run on an authorized private preview

Only launch on a private ChatGPT preview under the owner's access controls. The host and forwarding headers must come from the configured private proxy. Never serve this listener on a public interface outside that isolation. Run with a clean checkout at the approved main revision and a stable, owner-only journal directory outside the checkout. Use an existing authorized profile. Do not start a new login.

```sh
node --use-env-proxy scripts/serve.mts "$RELAY_CHECKOUT" "$APPROVED_REVISION" "$PRIVATE_DIR/dispatch.journal"
```

Set PORT and CODEX_PREVIEW_HOST from the selected HTTPS preview. RELAY_CHECKOUT is the absolute canonical apps/relay directory. APPROVED_REVISION is its complete Git commit. Use the Cloud runtime preview supervisor for wake recovery. Preserve approved network routing without copying credentials. Keep the journal and owner session scope stable across restarts. It is safe to poll both pages. A retry checks current state. A partial or ambiguous write requires receipt reconciliation and cannot be replayed by retrying.

The live status reports the production release separately from the requested revision. A successful dry run, staged value, simulated release, readiness response or connected browser does not prove an authenticated operation on production.

## Experience acceptance

Run `node manual/measure.mts <preview-origin> <port> <output-path-prefix> 490 dark` against a controlled test preview. The browser checks three framed loads and saves the first screenshot. Review the rendered marks alongside the automated checks. A repository path or App slug such as `hobo-ci` is a service identifier and stays visible. The wordmark check flags standalone brand text.

Acceptance rubric for the private relay recovery journey. The initial release floor is 5/10 per area. Full credit requires each additional observed check. An unobserved outcome earns no credit. The first five points require the entire named foundation, with one further point per check in the right column.

| Metric | Foundation worth 5 | Five additional checks |
|---|---|---|
| Orientation | Named target, truthful state, plain language explanation | Existing brand mark, official illustration, correct revision, accurate count, clear next action |
| Elicitation | The requested missing inputs appear using the design system and JSON Render | Correct labels, inline validation, focus first error, drafts survive polling, no repeated questions for resolved fields |
| Access and privacy | No credential prompts, leaked answers or unverified writes | No answers in storage, no URLs with answers, reject foreign origin, one-use encrypted answers, expiry clears pending approval |
| Interaction | Useful in both preview and external page | Keyboard submission, visible focus, 320px fit, dark theme, external window opens to the same workflow |
| Recovery | Real rechecks with actionable results | Single in-flight check, bounded backoff, reconnect on network restoration, recover after host restart, no blind write replay |
| Delivery | No deployment on a failed preflight and no unsupported success claim | Verified store change, qualified preview, identical artifact promotion, production readiness matching the revision, authenticated operation on live relay |

Run three unchanged baselines, then up to five local rounds, one change per round. Accept at least one additional check with no regression. Stop after three rejected changes or when no safe progress remains. Train on the reported 10 gaps at tablet width. Select using narrow, wide and dark cases, confirm on a fresh viewport with a changed subset and a transport interruption. Local tests use synthetic answers only. Live delivery points require live evidence. No model API or new infrastructure spend.
