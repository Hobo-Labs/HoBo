import type { ApplicationObservation } from "../../src/operations.js";

export const now = 1_800_000_000_000;
export const healthy: ApplicationObservation = {
	scope: {
		tenant: "studio",
		project: "assistant",
		environment: "prod",
		resource: "server",
	},
	name: "Assistant",
	revision: "r1",
	evidenceRef: "probe-1",
	observedAtMs: now - 1000,
	install: "complete",
	reachability: "reachable",
	ownerAccess: "confirmed",
	model: "owner-confirmed",
	tls: "valid",
	lastHealthyAtMs: now - 1000,
	address: "https://assistant.example.org",
	services: [
		{ name: "server", state: "healthy", dependsOn: ["browser"] },
		{
			name: "browser",
			state: "healthy",
			dependsOn: [],
			recovery: "Chat still works. Plan a retry to restore web tasks.",
		},
	],
	logs: [],
	guides: [],
	disk: { usedMiB: 10, totalMiB: 100 },
};
