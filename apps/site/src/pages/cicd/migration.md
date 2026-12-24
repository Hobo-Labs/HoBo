---
layout: ../../layouts/Docs.astro
title: Continuous migration
description: "Placement as a standing decision: Dispatcher, dual windows, Trails, identity.continuous, and the same plan→gate→converge path as deploy."
---

# Continuous migration

HoBo’s differentiator: placement is a **standing decision**, not a historical one. When a cheaper or better-policy home opens, the platform plans the move, gates it, and converges — without a rewrite or a weekend war room.

## Check a Docker Compose app before moving

[Review a Compose app in your browser](/HoBo/move/). Try the photo library
sample, or use a sanitized Compose JSON export up to 256 KiB. A Compose
export can include resolved credentials. Remove sensitive values and check
that service names are safe to display before selecting a file.

The review lists services, dependencies, container ports and storage. Check
each warning, copy files from host folders separately and test a database
restore before switching traffic. The page reads the file locally. It never
uploads the export, connects to a host or moves the app.

Use **Clear review** to remove the results or cancel a pending read. Selecting
another file replaces the previous review, even if the new file is unreadable
or too large.

## Assess an app on another platform

The HoBo CLI can assess an app from a local JSON file. It covers Railway,
Vercel and Docker Compose, including apps that run on Coolify or Dokploy.

**Docker Compose.** Export the file with this command, which keeps variables
as names instead of writing their values:

```bash
docker compose --profile '*' config --no-interpolate --no-path-resolution --format json > compose-export.json
hobo import inspect file=compose-export.json
```

Add `source=coolify` or `source=dokploy` if the app runs there. If the
assessment asks which source it is and the app runs on neither, add
`source=compose`.

**Railway or Vercel.** Write a short inventory of resource names. This is not
the platform's own `railway.json` or `vercel.json`. Leave out all values:

```json
{
  "source": "railway",
  "services": ["web"],
  "databases": ["postgres"],
  "volumes": ["store"],
  "environmentNames": ["SESSION_KEY"],
  "mounts": { "database/postgres": ["store"] },
  "dependencies": { "service/web": ["database/postgres"] }
}
```

```bash
hobo import inspect file=railway-inventory.json source=railway
hobo import inspect file=vercel-inventory.json source=vercel
```

**This is an assessment of an export, not a connected, automated migration.**
HoBo reads one local file. It does not sign in to the source platform, copy
data, change DNS or change the source app. You carry out the steps it lists.

The assessment gives you:

- the blockers to resolve first
- the order to move services, databases and volumes
- steps for your source platform
- what will pause during the move, and which services stay down with it
- who moves the data, and when to stop

HoBo does not estimate how long the move will take. Measure downtime in a
rehearsal. Services that use the data being moved can be down for the whole
copy and restore, not only for the route change. HoBo also never fills in a
secret. An owner sets each secret again at the destination.

For an image it does not recognize that writes to a volume, the assessment
asks you to check with its owner whether it is a database.

### What stays blocked

| Source | Blocked until you act |
|---|---|
| Railway | Settings, including sealed values, and mounts without a matching volume |
| Vercel | Settings, including Secret variables, and functions |
| Docker Compose | Missing references, host folders and files, storage named by a variable, privileged services and variables without a value |
| Coolify | Its proxy network, server folders, shared variables and generated values |
| Dokploy | `dokploy-network`, `../files` folders and shared variables |

The [CLI guide](https://github.com/Hobo-Labs/HoBo/blob/main/apps/cli/README.md#review-an-existing-app-before-importing)
describes every field. Check each file for private values before you share it.

## Same path as deploy

| Step | Deploy (`hobo up`) | Continuous migrate |
|---|---|---|
| Plan | DeploymentPlan DAG | Same |
| Gate | Gatekeeper | Same (+ can-migrate / can-trail as needed) |
| Converge | ResourceActors | Same |
| Observe | Events + inspect | Same |

There is **no** separate migration engine with different trust properties.

## What triggers re-placement

- Price / credit / free-tier ranking updates (as **ranking input**, dated sources)
- Policy or residency changes
- Reliability / SLO signals
- Explicit human or Crew proposal
- Trail recipe readiness

Dispatcher owns continuous re-entry; FinOps Crew **advises**.

## Dual windows

Schema/data duals, identity dual-path, and traffic duals (Harness weights) let you run old and new in parallel until cutover gates pass. Fail closed on integrity — never “best effort drop events.”

## Trails

App-owned recipes compose platform steps (schema dual, junction rebind, `identity.continuous`, progressive cutover). Pure identity continuous still requires **zero** Trail authoring. See [Trails](/HoBo/primitives/trails/).

## What migration is not

- Not downtime-required by default (progressive + dual)
- Not a free pass around can-deploy
- Not silent rebinding of external customer domains without policy
- Not account-hopping within a provider to reset free tiers

## Testing

[Migration fixtures](/HoBo/testing/migration/) · [Dual fixtures](/HoBo/testing/dual-fixtures/) · [Deployment rehearsal](/HoBo/testing/deployment/)

## Related

[Progressive delivery](/HoBo/cicd/progressive-delivery/) · [Control plane](/HoBo/architecture/control-plane/) · [Matching](/HoBo/reference/matching/)
