package provider_evidence

import (
	"list"
	"strings"
	"time"
)

#Url: =~"^https://[^ ]+$"

#Observation: {
	checkedAt: time.Format("2006-01-02")
	{
		read?:  #Url
		quotes: [...string & strings.MinRunes(12)] & list.MinItems(1)
	} | {
		npm: {
			name:   =~"^(@[a-z0-9._-]+/)?[a-z0-9._-]+$"
			latest: =~"^[0-9]+\\.[0-9]+\\.[0-9]+$"
		}
	}
}

observations: [=~"^packages/internal/providers/[a-z]+/[a-z0-9-]+$"]: [#Url]: #Observation

observations: {
	"packages/internal/providers/ci/runner-catalog": {
		"https://www.blacksmith.sh/pricing": {
			checkedAt: "2026-11-17"
			quotes:    ["Ubuntu x64 $0.004 /min", "3,000 free min/mo."]
		}
		"https://depot.dev/docs/github-actions/runner-types": {
			checkedAt: "2026-11-17"
			quotes: [
				"depot-ubuntu-24.04 2 8 GB 100 GB 2GB $0.006 1x",
				"depot-ubuntu-24.04-4 4 16 GB 130 GB 4GB $0.012 2x",
			]
		}
		"https://namespace.so/pricing": {
			checkedAt: "2026-11-17"
			quotes:    ["$0.003 / min", "$0.006 / min", "$0.048 / min"]
		}
		"https://www.warpbuild.com/pricing": {
			checkedAt: "2026-11-17"
			quotes:    ["CI runners, billed per minute", "Linux x86-64, 2 vCPU $0.004", "32 vCPU, 128GB RAM $0.064"]
		}
		"https://www.ubicloud.com/docs/about/pricing": {
			checkedAt: "2026-11-17"
			quotes: [
				"2 8GB $0.00125/min",
				"4 16GB $0.00250/min",
				"8 32GB $0.00500/min",
				"16 64GB $0.01000/min",
				"30 120GB $0.01875/min",
			]
		}
		"https://docs.boat.dev/ci.md": {
			checkedAt: "2026-12-26"
			quotes:    ["| `default` | **\\$0.0035** | 4 vCPU | 8 GB |"]
		}
		"https://docs.boat.dev/pricing.md": {
			checkedAt: "2026-11-09"
			quotes:    ["| `default` | **\\$0.036** | 4 vCPU | 8 GB |"]
		}
		"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/ci/core/RUNNER-QUEUE.md": {
			checkedAt: "2026-11-09"
			quotes:    ["`concurrency` from `runnerRouting.box.slots`"]
		}
		"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/providers/ci/gh-actions/README.md": {
			checkedAt: "2026-11-09"
			quotes:    ["The `local` provider dispatches the existing bridge to `hobo-local-host`"]
		}
		"https://docs.github.com/en/actions/tutorials/use-actions-runner-controller/deploy-runner-scale-sets": {
			checkedAt: "2026-11-09"
			quotes:    ["maxRunners is the max number of runners the auto scaling runner set will scale up to"]
		}
		"https://www.agent37.com/docs/agents-api/vm-instances.md": {
			checkedAt: "2026-12-26"
			quotes:    ["| 4 | 8 GB | 2-100 GB | 6 GB | \\$22.48 |"]
		}
		"https://usejog.com/docs/runners/": {
			checkedAt: "2026-11-09"
			quotes:    ["jog-4vcpu 4 vCPU · 16 GB $0.0024", "5,000 free minutes a month while you have credits"]
		}
		"https://modal.com/pricing": {
			checkedAt: "2026-11-09"
			quotes:    ["$0.00003942 0.00003942 / core / sec", "$0.00000667 0.00000667 / GiB / sec"]
		}
		"https://www.daytona.io/pricing": {
			checkedAt: "2026-11-10"
			quotes:    ["vCPU $0.0504/h", "GiB $0.0162/h"]
		}
		"https://e2b.dev/pricing": {
			checkedAt: "2026-11-10"
			quotes:    ["4 Hobby / Pro $0.000056/s", "1 Hobby / Pro $0.0000045/s"]
		}
		"https://lizard.build/docs/platform/limits.md": {
			checkedAt: "2026-11-10"
			quotes:    ["4 vCPU / 8 GB | 40 GB | $0.0324 per hour"]
		}
		"https://northflank.com/pricing": {
			checkedAt: "2026-11-10"
			quotes:    ["From $0.01667 per vCPU hour", "$0.00833/ GB / hour"]
		}
		"https://www.freestyle.sh/pricing": {
			checkedAt: "2026-11-10"
			quotes:    ["Hour of vCPU $0.04032", "Hour of GiB Memory $0.0129"]
		}
		"https://blaxel.ai/pricing": {
			checkedAt: "2026-11-10"
			quotes:    ["$0.0000115 / GB RAM · second"]
		}
		"https://lizard.build/ci": {
			checkedAt: "2026-11-10"
			quotes:    ["$0.00054/min 4 vCPU 8 GB"]
		}
		"https://developers.cloudflare.com/containers/platform/pricing/": {
			checkedAt: "2026-12-26"
			quotes:    ["$0.0000025 per additional GiB-second", "$0.000020 per additional vCPU-second"]
		}
		"https://docs.github.com/en/actions/reference/runners/github-hosted-runners": {
			checkedAt: "2026-11-09"
			quotes:    ["free and unlimited on public repositories"]
		}
		"https://docs.github.com/en/billing/reference/actions-runner-pricing": {
			checkedAt: "2026-11-09"
			quotes:    ["actions_linux $0.006", "linux_4_core $0.012"]
		}
	}
	"packages/internal/providers/cloud/cloudflare": {
		"https://developers.cloudflare.com/workers/platform/claim-deployments/": {
			checkedAt: "2026-12-26"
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
			quotes:    ["https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/{script_name}/subdomain"]
		}
		"https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/script_and_version_settings/methods/get/": {
			checkedAt: "2026-12-26"
			quotes:    ["https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/{script_name}/settings"]
		}
	}
	"packages/internal/providers/cloud/netlify": {
		"https://docs.netlify.com/api-and-cli-guides/cli-guides/get-started-with-cli/": {
			checkedAt: "2026-12-25"
			quotes:    ["You have one hour to claim ownership of the deployed project", "After one hour, unclaimed projects are removed"]
		}
		"https://docs.netlify.com/deploy/create-deploys/": {
			checkedAt: "2026-12-25"
			quotes:    ["This creates a temporary project with a live URL that you can claim within one hour"]
		}
		"https://cli.netlify.com/commands/deploy/": {
			checkedAt: "2026-12-25"
			quotes:    ["deploy anonymously and create a claimable site instead of requiring authentication", "Do not run build command before deploying"]
		}
		"https://registry.npmjs.org/netlify-cli/latest": {
			checkedAt: "2026-12-25"
			npm:       {name: "netlify-cli", latest: "27.33.0"}
		}
	}
	"packages/internal/providers/cloud/ttl-sh": {
		"https://ttl.sh": {
			checkedAt: "2026-12-25"
			quotes:    ["Push and pull without any credentials whatsoever", "Set your TTL from minutes to 24 hours", "Free forever. Zero sign-up."]
		}
		"https://github.com/opencontainers/distribution-spec": {
			checkedAt: "2026-12-25"
			read:      "https://raw.githubusercontent.com/opencontainers/distribution-spec/main/spec.md"
			quotes:    ["To push a manifest, perform a `PUT` request to a path in the following format"]
		}
	}
	"packages/internal/providers/cloud/vercel": {
		"https://vercel.com/docs/deployments/claim-deployments": {
			checkedAt: "2026-12-25"
			quotes:    ["This returns a code (valid for 24 hours) that allows the agent to transfer the project to another team", "resource transfer are Neon, Supabase, and Prisma"]
		}
		"https://vercel.com/docs/integrations/create-integration/marketplace-flows": {
			checkedAt: "2026-12-25"
			quotes:    ["will not automatically redeploy the projects. The user must redeploy them manually"]
		}
		"https://vercel.com/docs/functions/limitations": {
			checkedAt: "2026-12-25"
			quotes:    ["Hobby: 300s default and maximum"]
		}
		"https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment": {
			checkedAt: "2026-12-25"
			quotes:    ["/v13/deployments", "inline small files directly in the request body"]
		}
		for path in ["projects", "reference/endpoints/projects"] {
			"https://vercel.com/docs/rest-api/\(path)/create-project-transfer-request": {
				checkedAt: "2026-12-25"
				quotes:    ["Returns a code that remains valid for 24 hours", "/projects/{idOrName}/transfer-request"]
			}
			"https://vercel.com/docs/rest-api/\(path)/find-a-project-by-id-or-name": {
				checkedAt: "2026-12-25"
				quotes:    ["/v9/projects/{idOrName}"]
			}
		}
		for path in ["authentication", "reference/endpoints/authentication"] {
			"https://vercel.com/docs/rest-api/\(path)/delete-an-authentication-token": {
				checkedAt: "2026-12-25"
				quotes:    ["/v3/user/tokens/{tokenId}", "it will no longer be valid for future HTTP requests"]
			}
		}
	}
	"packages/internal/providers/data/neon": {
		"https://neon.com/docs/reference/claimable-postgres": {
			checkedAt: "2026-08-08"
			quotes:    ["https://neon.new/api/v1/database"]
		}
		"https://neon.com/blog/neon-launchpad": {
			checkedAt: "2026-08-08"
			quotes:    ["Your connection strings will continue to work"]
		}
		"https://neon.new/": {
			checkedAt: "2026-08-08"
			quotes:    ["curl -X POST https://neon.new/api/v1/database"]
		}
	}
	"packages/internal/providers/data/prisma-postgres": {
		"https://docs.prisma.io/docs/postgres/npx-create-db": {
			checkedAt: "2026-12-25"
			quotes:    ["72 hours by default; --ttl sets 30m or 1h to 72h", "https://create-db.prisma.io/claim?projectID=proj_"]
		}
		"https://www.npmjs.com/package/create-db/v/1.2.1": {
			checkedAt: "2026-12-25"
			npm:       {name: "create-db", latest: "1.10.0"}
		}
		"https://github.com/prisma/create-db": {
			checkedAt: "2026-12-25"
			read:      "https://raw.githubusercontent.com/prisma/create-db/main/README.md"
			quotes:    ["The default TTL is 72 hours", "Rate limiting (100 requests/minute)"]
		}
	}
	"packages/internal/providers/data/upstash": {
		"https://upstash.com/docs/redis/sdks/ts/getstarted": {
			checkedAt: "2026-12-25"
			quotes:    ["Free, no signup; the response is markdown with credentials and a quickstart"]
		}
		"https://upstash.com/docs/redis/help/support": {
			checkedAt: "2026-12-25"
			quotes:    ["support@upstash.com"]
		}
		"https://upstash.com/blog/redis-database-for-agents": {
			checkedAt: "2026-12-25"
			quotes:    ["and you get the same database back. The endpoint returns the existing credentials", "Unclaimed databases auto-delete after three days"]
		}
	}
}
