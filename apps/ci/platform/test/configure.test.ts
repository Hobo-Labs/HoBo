import {
	parseCiProjectConfig,
	selectCiEnvironment,
} from "@hobo/ci-gh-actions/project-config";
import { expect, it } from "vitest";
import { configureHostedCi, integrations } from "../src/configure.js";

const offers = integrations.map(({ provider, runsOn }) => ({
	id: provider,
	provider,
	providerAccountId: `account-${provider}`,
	runsOn: runsOn[0],
	backend: "gh-actions",
	enabled: true,
	bridgeAcknowledged: true,
	priceMicrosPerMinute: 1000,
	concurrency: 1,
	budgetMicros: 100000,
	observedAt: "2026-12-01T00:00:00Z",
	validUntil: "2027-01-01T00:00:00Z",
	sourceUrl: "https://example.test/evidence",
}));

function configure(entries: typeof offers) {
	const config = {
		accounts: [
			{
				id: "team",
				maxRuntimeMinutes: 10,
				startupMinutes: 2,
				budgetMicros: 100000,
				offers: entries,
			},
		],
	};
	return configureHostedCi(
		JSON.stringify(config),
		"team",
		"https://ci.example.test",
	);
}

it.each(offers)(
	"binds $provider to the exact provisioned account and host",
	(offer) => {
		const json = configure([offer]);
		const environment = selectCiEnvironment(parseCiProjectConfig(json), "ci");
		expect(environment.policy.providers).toMatchObject([
			{
				id: offer.id,
				kind: offer.provider,
				connectionRef: offer.providerAccountId,
				runsOn: offer.runsOn,
				enabled: true,
			},
		]);
		expect(environment.policy.pool?.architecture).toBe(
			offer.provider === "flamewill" ? "arm64" : "x64",
		);
		expect(environment.policy.budget?.limitMicros).toBe(100000);
		expect(JSON.parse(json).runnerOrder.steps).toEqual([
			{ key: offer.provider },
		]);
	},
);

it("preserves disabled offers without offering their routes", () => {
	const [first, second] = offers;
	if (!first || !second) throw new Error("missing provider fixtures");
	const result = JSON.parse(configure([first, { ...second, enabled: false }]));
	expect(result.runnerOrder.steps).toEqual([{ key: first.provider }]);
	expect(result.integrations[1].enabled).toBe(false);
	expect(result.environments.ci.policy.providers[1].enabled).toBe(false);
});

it("rejects mismatched hosts, unacknowledged bridges and mixed CPU pools", () => {
	const first = offers[0];
	if (!first) throw new Error("missing provider fixture");
	expect(() => configure([{ ...first, runsOn: "ubuntu-24.04" }])).toThrow();
	expect(() => configure([{ ...first, bridgeAcknowledged: false }])).toThrow();
	expect(() => configure(offers)).toThrow();
});

it("binds all 23 x64 hosts together in Station order", () => {
	const hosts = offers.filter(({ provider }) => provider !== "flamewill");
	expect(hosts).toHaveLength(23);
	const project = JSON.parse(configure([...hosts].reverse()));
	expect(project.runnerOrder.steps).toEqual(
		hosts.map(({ provider }) => ({ key: provider })),
	);
	expect(project.integrations).toHaveLength(hosts.length);
});
