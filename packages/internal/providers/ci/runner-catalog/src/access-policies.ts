import type { RunnerAccessPolicy } from "@hobo/ci-core/runner-order";

export const JOG_LABEL = /^jog(?:-max)?(?:-(?:2|4|8|16|32)vcpu)?$/u;

export const runnerAccessPolicies = {
	jog: {
		group: "unrestricted",
		publicAccess: "group",
		publicEvents: [
			"push",
			"merge_group",
			"schedule",
			"workflow_dispatch",
			"repository_dispatch",
			"release",
			"pull_request",
		],
		waitlist: true,
		prepaid: true,
		sizeLimit: true,
		retainPublicRules: true,
		requireWrite: true,
		acceptsLabel: (label: string) => JOG_LABEL.test(label),
	},
	blacksmith: { organizationOnly: true, publicAccess: "supported" },
	depot: { organizationOnly: true, group: "effective", publicAccess: "group" },
	warpbuild: {
		organizationOnly: true,
		group: "effective",
		publicAccess: "group",
	},
	boat: { publicAccess: "confirm", publicUsers: true },
	namespace: { publicAccess: "supported" },
	ubicloud: { publicAccess: "confirm" },
	"runs-on": { publicAccess: "confirm" },
	custom: { publicAccess: "confirm" },
} as const satisfies Readonly<Record<string, RunnerAccessPolicy>>;
