---
type: Runbook
title: "Fleet runbook: install and upgrade"
description: "Deploy NATS, the fleet authority, the witness and the peer-to-peer relays in the standalone or high-availability profile, upgrade them, and move a deployment onto the fleet."
tags: [hobo, fleet, runbook, maintenance, deploy]
---

# Install and upgrade

The assets are in [`packages/internal/fleet/authority/deploy/`](../../../packages/internal/fleet/authority/deploy/README.md); its
"Before the first start" section is the authoritative list of secrets and
files. Profiles are described in
HoBo Fleet.

## Install

1. **Key ceremony.** `hobo fleet ops ceremony --config <authority.json>`
   against the OpenBao the config names. It prints the NATS operator key as
   two shares; give them to two different people and store neither on a
   host. It refuses to run twice (`conflict`).
2. **OAuth clients.** Register the authority as an OAuth client with GitHub
   and with the organisation's identity provider; store the client secrets in
   the secret store. Until then only the test sign-in provider exists.
3. **Files.** Write `operator.conf` from `<secretPrefix>/operator-jwt`; place
   the NATS, relay and authority TLS material and each workload's OpenBao
   token as `packages/internal/fleet/authority/deploy/README.md` lists; edit `config/*.json` (issuer
   origin, tenant, NATS and relay URLs, OpenBao address).
4. **NATS.** Start NATS (one server standalone, three in high availability).
   Run 2.15.4, the version tested here. Moving an existing fleet to it has an
   order: see [Moving to NATS 2.15.4](#moving-to-nats-2154). Never run a
   version below 2.14.3.
5. **Provision once.** `docker compose -f packages/internal/fleet/authority/deploy/compose.<profile>.yml
   run --rm provision`, or apply the kustomization and let the
   `hobo-fleet-provision` job run. This is `hobo fleet ops provision
   [--replicas 1|3]`, an operator task; no service holds the provisioner's
   credentials. Provisioning uses the authority's configured
   `calloutXkeySecret`, `natsCredentialsSecret`, `natsSentinelCredentialsSecret`
   and `witnessNatsCredentialsSecret`. Omitted or empty names use the defaults
   under `secretPrefix`. Give each secret a distinct path.
6. **Start the rest:** the authority (two or more replicas in high
   availability), the witness (another OS account standalone, another host in
   high availability), the relays. `GET /readyz` on the authority must answer
   200.
7. **Fleets.** `hobo fleet fleet apply <policy-file>` for each fleet. A
   `ONE_ACTIVE` policy is refused by the authority (`one-active-authority`):
   one-active fleets run only in local mode.
8. **Enroll devices** ([enroll, suspend, unlock, revoke](./enroll-suspend-unlock-revoke.md)).
   On the CI box: drain and stop the worker, enroll it with a token, start the
   new worker.

## Moving to NATS 2.15.4

2.15.4 refuses every device whose callout answer is signed by a scoped key,
which is how authorities before this version signed it. Change the keys first,
while the old server still runs; it accepts both.

1. Install the new `hobo` CLI and authority image.
2. Run `hobo fleet ops provision` again with the replica count you use. It
   adds the account signing key to the account and stores it with the callout's
   xkey. Rotated keys are kept.
3. Restart every authority replica. The log must not show component `callout`
   with status `not-started`, and a restarted device must reconnect.
4. Move NATS to 2.15.4. In high availability move one server at a time, and
   check that a device reconnects through it before you move the next.

If devices are refused after step 4, step 2 or 3 was skipped; follow
[callout outage](./callout-outage.md).

## Moving an existing relay's cache fleet

Deploy the relay with `membership_epochs` false. It reads its existing
assignment log, keeps the same active backend and keeps writing format 1,
which the previous relay also reads, so redeploying the previous relay and
worker image goes back. After a full day of normal runs, delete the retired
repository variables and the old buckets (`*-mesh-nodes`, `*-mesh-claims`,
`*-mesh-config`), then set `membership_epochs` true. The next tick decides
the pin entry and the log moves to format 2; from then on the previous relay
cannot read the log and problems are fixed forward. Every relay instance must
run one configuration while the pin is being decided.

## Upgrade the services

Images are the release images of the
[release service images runbook](./release-service-images.md); set
`HOBO_FLEET_VERSION` (and `HOBO_FLEET_IMAGE_PREFIX`). Upgrade one authority
replica at a time; the journal's compare-and-set keeps replicas consistent
while versions are mixed. Upgrade NATS servers one at a time and wait for
each to rejoin the cluster ([NATS server loss](./nats-server-loss.md) applies
if one does not). Upgrade the witness last; checkpoints wait for it, nothing
else does.

## Isolate the cluster network of an earlier Compose deployment

Deployments of `compose.ha.yml` made before the cluster network was isolated
let any account on the Docker host open a connection to port 6222. The port
still asked for a certificate. Applying the new file needs Docker Engine 28 or
later and restarts all three NATS servers together, so plan a short
interruption. The data volumes are kept.

1. Upgrade the servers one at a time first, if their version changes too.
   Compose keeps the old network during this step and warns that its
   configuration has changed.
2. Run `docker compose -f packages/internal/fleet/authority/deploy/compose.ha.yml up -d --wait` without
   naming a service. Compose recreates the network and the containers on it.
3. `docker network inspect hobo-fleet-ha_nats-cluster --format '{{json .Options}}'`
   must show both gateway modes as `isolated`, and the cluster must report
   three peers.

## Upgrade a device

There is no self-update. A fleet's `min_agent_version` refuses older agents
at ranking and at credential refresh (`agent-outdated`,
`hobo_fleet_update_required`). Raise it only after the new version is
installed where it needs to be; reinstall with whatever installed the old
one, then `hobo fleet service install` again if the unit changed.
