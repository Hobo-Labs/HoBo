# Relay bootstrap

Use these paths when the deployed relay is unavailable.

Use `hobo ci deploy` to deliver the relay through HoBo CD. It reads the
**CI** owner session for the relay directory. The prebuilt bundle carries
the store coordinates from that session. Never commit them.

On a host with a private owner handoff, first call HoBo MCP's
`choose_secret_store` with the absolute path to this checkout's relay:

```json
{"cwd":"/path/to/HoBo/apps/relay","family":"ci"}
```

Use the same directory for deployment. Omit `reselect` to reuse eligible
access. Omitting `family` selects CD, so a successful call without it does
not establish that CI can open the store. Keep credentials out of tool
arguments and chat.

If the result is `receipt-missing`, preserve the saved session and pending
write. Follow [receipt recovery](../cli/README.md#deliver-when-the-original-receipt-is-unavailable)
or [independent delivery on a new owner host](../cli/README.md#deliver-through-independent-connections-on-a-new-owner-host).
Do not sign in again or replay the write to clear the hold.

After the fix is merged to `main`, set the intended revision once and use one `HOBO_HOME` for both commands. The second command is refused unless the first qualified that exact commit in this journal:

```sh
export HOBO_HOME="${HOBO_HOME:-$HOME/.hobo}"
export HOBO_CI_RELAY_URL="https://hobo-ci.vercel.app"
ref=main
sha=<40-character-lowercase-commit>

hobo ci deploy --cwd apps/relay --ref "$ref" --sha "$sha" \
  --target preview --provision --wait
hobo ci deploy --cwd apps/relay --ref "$ref" --sha "$sha" \
  --target production --provision --wait
```

Do not change `HOBO_HOME` between commands: production consumes preview's qualification from the CD journal under that home. Production also verifies that `HOBO_CI_RELAY_URL/healthz` serves `$sha` and that `/readyz` answers 200.

Run both from a checkout at `$sha`: preview builds that checkout once and stages it, and production promotes that same build, rolling back if production verification fails.

Never Git-link the Vercel project. Bootstrap uses direct HoBo CD deployment only.
