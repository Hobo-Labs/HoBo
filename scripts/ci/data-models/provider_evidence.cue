package provider_evidence

import (
	"list"
	"strings"
	"time"
)

#Url: =~"^https://[^ ]+$"

#Observation: {
	checkedAt: time.Format("2006-01-02")
	readBy?:   "agent" | "person"
	if checkedAt >= "2026-12-26" {readBy!: _}
	{
		read?:  #Url
		quotes: [...string & strings.MinRunes(12)] & list.MinItems(1)
		usdPerMinute?: [string]: number & >=0
	} | {
		npm: {
			name:   =~"^(@[a-z0-9._-]+/)?[a-z0-9._-]+$"
			latest: =~"^[0-9]+\\.[0-9]+\\.[0-9]+$"
		}
	}
}

observations: [=~"^packages/internal/providers/[a-z]+/[a-z0-9-]+$"]: [#Url]: #Observation

recordedCalls: [=~"^packages/internal/providers/(cloud|data)/[a-z0-9-]+$"]: =~"^contracts/[a-z0-9-]+\\.pact\\.json$"

recordedCalls: {
	"packages/internal/providers/cloud/cloudflare":     "contracts/provider-cloudflare-temporary-account.pact.json"
	"packages/internal/providers/cloud/netlify":        "contracts/provider-netlify-site-api.pact.json"
	"packages/internal/providers/cloud/ttl-sh":         "contracts/provider-ttl-sh-registry.pact.json"
	"packages/internal/providers/cloud/vercel":         "contracts/provider-vercel-project-transfer-api.pact.json"
	"packages/internal/providers/data/neon":            "contracts/provider-neon-boundary.pact.json"
	"packages/internal/providers/data/prisma-postgres": "contracts/provider-prisma-postgres-create-db.pact.json"
	"packages/internal/providers/data/upstash":         "contracts/provider-upstash-start-redis.pact.json"
}

observations: {
	"packages/internal/providers/ci/runner-catalog": {
		"https://www.blacksmith.sh/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["Ubuntu x64 $0.004 /min", "3,000 free min/mo."]
			usdPerMinute: {
				"blacksmith-4vcpu": 0.002 * 4
				for vcpus in [2, 4, 8, 16, 32] {"blacksmith-\(vcpus)vcpu-ubuntu-2404": 0.002 * vcpus}
			}
		}
		"https://depot.dev/docs/github-actions/runner-types": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"depot-ubuntu-24.04 2 8 GB 100 GB 2GB $0.006 1x",
				"depot-ubuntu-24.04-4 4 16 GB 130 GB 4GB $0.012 2x",
			]
			usdPerMinute: {
				"depot-4vcpu":        0.012
				"depot-ubuntu-24.04": 0.006
				for vcpus in [4, 8, 16, 32, 64] {"depot-ubuntu-24.04-\(vcpus)": 0.003 * vcpus}
			}
		}
		"https://namespace.so/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["$0.003 / min", "$0.006 / min", "$0.048 / min"]
			usdPerMinute: {
				for vcpus in [2, 4, 8, 16, 32] {"nscloud-ubuntu-24.04-amd64-\(vcpus)x\(vcpus*2)": 0.0015 * vcpus}
			}
		}
		"https://www.warpbuild.com/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["CI runners, billed per minute", "Linux x86-64, 2 vCPU $0.004", "32 vCPU, 128GB RAM $0.064"]
			usdPerMinute: {
				for vcpus in [2, 4, 8, 16, 32] {"warp-ubuntu-2404-x64-\(vcpus)x": 0.002 * vcpus}
			}
		}
		"https://www.ubicloud.com/docs/about/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"2 8GB $0.002/min",
				"4 16GB $0.004/min",
				"8 32GB $0.008/min",
				"16 64GB $0.016/min",
				"30 120GB $0.030/min",
				"All new users get the superior performance of our premium runners by default",
			]
			usdPerMinute: {
				for vcpus in [2, 4, 8, 16, 30] {"ubicloud-standard-\(vcpus)": 0.001 * vcpus}
			}
		}
		"https://docs.boat.dev/ci.md": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"| `small` | **\\$0.00175** | 2 vCPU | 4 GB |",
				"| `default` | **\\$0.0035** | 4 vCPU | 8 GB |",
				"| `large` (\\$100+ plan) | **\\$0.007** | 8 vCPU | 16 GB |",
				"| `xlarge` (\\$250+ plan) | **\\$0.01944** | 16 vCPU | 32 GB |",
			]
			usdPerMinute: {
				"boat-small":  0.00175
				"boat":        0.0035
				"boat-large":  0.007
				"boat-xlarge": 0.01944
			}
		}
		"https://docs.boat.dev/pricing.md": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["| `default` | **\\$0.036** | 4 vCPU | 8 GB |"]
			usdPerMinute: "boat-sandbox": 0.036 / 60
		}
		"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/ci/core/RUNNER-QUEUE.md": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["`concurrency` from `runnerRouting.box.slots`"]
			usdPerMinute: "hobo-box": 0
		}
		"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/providers/ci/gh-actions/README.md": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["The `local` provider dispatches the existing bridge to `hobo-local-host`"]
			usdPerMinute: "agent-box": 0
		}
		"https://docs.github.com/en/actions/how-tos/manage-runners/use-actions-runner-controller/deploy-runner-scale-sets": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["maxRunners is the max number of runners the auto scaling runner set will scale up to"]
			usdPerMinute: "arc-remote": 0
		}
		"https://www.agent37.com/docs/agents-api/vm-instances.md": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["| 4 | 8 GB | 2-100 GB | 6 GB | \\$22.48 |"]
			usdPerMinute: "agent37-vm-4vcpu": 22.48 / (30 * 24 * 60)
		}
		"https://usejog.com/docs/runners/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["jog-4vcpu 4 vCPU · 16 GB $0.0024", "5,000 free minutes a month while you have credits"]
			usdPerMinute: "jog-4vcpu": 0.0024
		}
		"https://modal.com/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["$0.00003942 0.00003942 / core / sec", "$0.00000667 0.00000667 / GiB / sec"]
			usdPerMinute: "modal-sandbox-4vcpu": (2*0.00003942 + 8*0.00000667) * 60
		}
		"https://www.daytona.com/pricing": {
			checkedAt: "2026-12-27"
			readBy:    "agent"
			read:      "https://www.daytona.com/pricing.md"
			quotes:    ["Apple M4 | $0.0706 | $0.101 |", "RAM | $0.0113 | $0.0162 |", "One core is equivalent to 2 vCPUs where SMT is available and enabled."]
			usdPerMinute: "daytona-vm-4vcpu": (2*0.101 + 8*0.0162) / 60
		}
		"https://e2b.dev/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["4 Hobby / Pro $0.000056/s", "1 Hobby / Pro $0.0000045/s"]
			usdPerMinute: {
				for plan in ["hobby", "pro"] {"e2b-\(plan)-4vcpu": (0.000056 + 8*0.0000045) * 60}
			}
		}
		"https://lizard.build/docs/platform/limits.md": {
			checkedAt: "2027-01-02"
			readBy:    "agent"
			quotes: [
				"Pro, $19 | 60 vCPU | 60 vCPU | 5",
				"Medium | 4 | 1 | 15 | 82 | 165 | 450",
				"Memory, disk, price and the templates each size works with are on [Templates and sizes](https://lizard.build/docs/sandboxes/templates.md)",
			]
			usdPerMinute: "lizard-sandbox-4vcpu": 0.0324 / 60
		}
		"https://northflank.com/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["From $0.01667 per vCPU hour", "$0.00833/ GB / hour"]
			usdPerMinute: "northflank-sandbox-4vcpu": (4*0.01667 + 8*0.00833) / 60
		}
		"https://www.freestyle.sh/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["Hour of vCPU $0.04032", "Hour of GiB Memory $0.0129"]
			usdPerMinute: "freestyle-vm-4vcpu": (4*0.04032 + 8*0.0129) / 60
		}
		"https://blaxel.ai/pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["$0.0000115 / GB RAM · second"]
			usdPerMinute: "blaxel-sandbox-4vcpu": 8 * 0.0000115 * 60
		}
		"https://lizard.build/ci": {
			checkedAt: "2026-12-30"
			readBy:    "agent"
			quotes:    ["Medium 4 vCPU, 8 GB, 40 GB disk $0.00054/min"]
			usdPerMinute: "lizard-runner-4vcpu": 0.00054
		}
		"https://developers.cloudflare.com/containers/platform/pricing/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["$0.0000025 per additional GiB-second", "$0.000020 per additional vCPU-second"]
			usdPerMinute: "cloudflare-sandbox-4vcpu": (4*0.000020 + 12*0.0000025) * 60
		}
		"https://docs.github.com/en/actions/reference/runners/github-hosted-runners": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["free and unlimited on public repositories"]
			usdPerMinute: "github-hosted-public": 0
		}
		"https://docs.github.com/en/billing/reference/actions-runner-pricing": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["actions_linux $0.006", "linux_4_core $0.012"]
			usdPerMinute: "github-hosted-private": 0.006
		}
	}
	"packages/internal/providers/cloud/cloudflare": {
		"https://developers.cloudflare.com/workers/platform/claim-deployments/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"must complete the claim within 60 minutes. Opening the claim URL before the deadline is not enough",
				"Up to 1,000 files, with each asset up to 5 MiB",
				"One database, with up to 100 MB per database and 100 MB total",
				#"curl "https://api.cloudflare.com/client/v4/provisioning/previews/challenge" \ -X POST"#,
				#"curl "https://api.cloudflare.com/client/v4/provisioning/previews" \ -X POST"#,
				#"https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$SCRIPT_NAME" \ -X PUT"#,
				"https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain",
			]
		}
		"https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/methods/create/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/{script_name}/subdomain"]
		}
		"https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/script_and_version_settings/methods/get/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/{script_name}/settings"]
		}
	}
	"packages/internal/providers/cloud/digitalocean": {
		"https://docs.digitalocean.com/products/droplets/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["DigitalOcean Droplets are Linux-based virtual machines (VMs) that run on top of virtualized hardware"]
		}
		"https://docs.digitalocean.com/products/volumes/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["Volumes are network-attached block storage"]
		}
		"https://docs.digitalocean.com/products/app-platform/details/limits/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["The host instances running App Platform containers do not provide persistent data storage"]
		}
	}
	"packages/internal/providers/cloud/netlify": {
		"https://docs.netlify.com/api-and-cli-guides/cli-guides/get-started-with-cli/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["You have one hour to claim ownership of the deployed project", "After one hour, unclaimed projects are removed"]
		}
		"https://docs.netlify.com/deploy/create-deploys/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["This creates a temporary project with a live URL that you can claim within one hour"]
		}
		"https://cli.netlify.com/commands/deploy/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["deploy anonymously and create a claimable site instead of requiring authentication", "Do not run build command before deploying"]
		}
		"https://registry.npmjs.org/netlify-cli/latest": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			npm:       {name: "netlify-cli", latest: "27.33.0"}
		}
		"https://docs.netlify.com/api-and-cli-guides/api-guides/get-started-with-api/": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["GET /api/v1/sites/{site_id} returns the specified site"]
		}
	}
	"packages/internal/providers/cloud/ttl-sh": {
		"https://ttl.sh": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["Push and pull without any credentials whatsoever", "Set your TTL from minutes to 24 hours", "Free forever. Zero sign-up."]
		}
		"https://github.com/opencontainers/distribution-spec": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			read:      "https://raw.githubusercontent.com/opencontainers/distribution-spec/main/spec.md"
			quotes: [
				"To push a manifest, perform a `PUT` request to a path in the following format",
				"perform a `GET` request to the following endpoint: `/v2/`",
				"perform a `GET` request to a URL in the following form: `/v2//manifests/`",
			]
		}
	}
	"packages/internal/providers/cloud/vercel": {
		"https://vercel.com/docs/deployments/claim-deployments": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["This returns a code (valid for 24 hours) that allows the agent to transfer the project to another team", "resource transfer are Neon, Supabase, and Prisma"]
		}
		"https://vercel.com/docs/integrations/create-integration/marketplace-flows": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["will not automatically redeploy the projects. The user must redeploy them manually"]
		}
		"https://vercel.com/docs/functions/limitations": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["Hobby: 300s default and maximum"]
		}
		"https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["/v13/deployments", "inline small files directly in the request body"]
		}
		for path in ["projects", "reference/endpoints/projects"] {
			"https://vercel.com/docs/rest-api/\(path)/create-project-transfer-request": {
				checkedAt: "2026-12-26"
				readBy:    "agent"
				quotes:    ["Returns a code that remains valid for 24 hours", "/projects/{idOrName}/transfer-request"]
			}
			"https://vercel.com/docs/rest-api/\(path)/find-a-project-by-id-or-name": {
				checkedAt: "2026-12-26"
				readBy:    "agent"
				quotes:    ["/v9/projects/{idOrName}"]
			}
		}
		for path in ["authentication", "reference/endpoints/authentication"] {
			"https://vercel.com/docs/rest-api/\(path)/delete-an-authentication-token": {
				checkedAt: "2026-12-26"
				readBy:    "agent"
				quotes:    ["/v3/user/tokens/{tokenId}", "it will no longer be valid for future HTTP requests"]
			}
		}
	}
	"packages/internal/providers/data/neon": {
		"https://neon.com/docs/reference/claimable-neon": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"https://claimable.neon.tech/v1/agent/identity",
				"https://claimable.neon.tech/v1/oauth2/token",
				"https://claimable.neon.tech/v1/projects/quiet-fog-12345678/credentials",
				"https://claimable.neon.tech/v1/projects/quiet-fog-12345678/claim",
				"Projects run Postgres 18. Unclaimed projects expire in 72 hours",
				"100 MB storage and 1 GB transfer",
				"Claim codes expire in 15 minutes",
				"it revokes the project key, access tokens, and database password",
			]
		}
		"https://neon.com/auth.md": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"POST https://claimable.neon.tech/v1/agent/identity",
				"POST https://claimable.neon.tech/v1/oauth2/token",
				"is optional and defaults to `aws-us-east-2`",
				"The unclaimed project dies at `expires_at` (72 hours today)",
			]
		}
	}
	"packages/internal/providers/data/prisma-postgres": {
		"https://docs.prisma.io/docs/postgres/npx-create-db": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["72 hours by default; --ttl sets 30m or 1h to 72h", "https://create-db.prisma.io/claim?projectID=proj_"]
		}
		"https://www.npmjs.com/package/create-db/v/1.2.1": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			npm:       {name: "create-db", latest: "1.10.0"}
		}
		"https://github.com/prisma/create-db": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			read:      "https://raw.githubusercontent.com/prisma/create-db/main/README.md"
			quotes:    ["The default TTL is 72 hours", "Rate limiting (100 requests/minute)"]
		}
		"https://github.com/prisma/create-db/tree/main/packages/create-db": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			read:      "https://raw.githubusercontent.com/prisma/create-db/main/packages/create-db/README.md"
			quotes:    ["npx create-db create     # The same, with the command named"]
		}
	}
	"packages/internal/providers/data/upstash": {
		"https://upstash.com/docs/redis/sdks/ts/getstarted": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes: [
				"send a POST request to https://upstash.com/start-redis",
				"Free, no signup; the response is markdown with credentials and a quickstart",
			]
		}
		"https://upstash.com/docs/redis/help/support": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["support@upstash.com"]
		}
		"https://upstash.com/blog/redis-database-for-agents": {
			checkedAt: "2026-12-26"
			readBy:    "agent"
			quotes:    ["and you get the same database back. The endpoint returns the existing credentials", "Unclaimed databases auto-delete after three days"]
		}
	}
}
