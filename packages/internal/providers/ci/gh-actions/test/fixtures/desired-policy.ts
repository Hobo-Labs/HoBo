export function desired() {
	return {
		accountId: "account-a",
		tenantId: "account-a",
		pool: { label: "hobo", os: "linux", architecture: "x64" },
		providers: [
			{
				id: "blacksmith-a",
				kind: "blacksmith",
				connectionRef: "owned-blacksmith-account",
				runsOn: "blacksmith-2vcpu-ubuntu-2404",
				enabled: false,
			},
		],
		budget: {
			scope: "ci-account",
			currency: "USD",
			limitMicros: 50000,
			period: "manual",
			timeZone: "UTC",
		},
		routing: {
			strategy: "min-cost",
			noEligibleProvider: "queue",
			unknownAllocation: "zero",
		},
		thresholds: [],
	};
}
