import {
	type AnswerRelayJobDeps,
	answerRelayJob as answerWithCatalog,
} from "../../src/runner-order/answer.js";
import { feedProviderHealth as feedWithCatalog } from "../../src/runner-order/provider-health-sqlite.js";
import type { RunnerStepCatalog } from "../../src/runner-order/providers.js";
import {
	testMachineAdvert as machineAdvert,
	testRelayJobMessage as relayJobMessage,
	testRouteRequest as routeRequest,
	InMemoryRunnerOrderSource as SourceWithCatalog,
} from "../../src/runner-order/testing.js";

const HOSTED_LABEL = "ubuntu-24.04";
const DEPOT_LABEL = "depot-ubuntu-24.04";
const ANY_MACHINE_LABEL = "self-hosted";

export const fixtureRunnerCatalog: RunnerStepCatalog = {
	machineLabels: [ANY_MACHINE_LABEL],
	hosted: new Map([
		[
			"depot",
			{
				displayName: "Depot",
				labelPrefixes: ["depot-"],
				sizes: [{ vcpus: 2, label: DEPOT_LABEL }],
				publicRepositories: "opt-in",
				source: "https://depot.dev/docs/github-actions/runner-types",
				observedAt: "2026-11-09T00:00:00Z",
			},
		],
	]),
	minutes: {
		key: "github",
		acceptsLabel: (label) => label.trim().toLowerCase() === HOSTED_LABEL,
		sizes: [{ vcpus: 2, label: HOSTED_LABEL }],
	},
};

export const feedProviderHealth = feedWithCatalog.bind(
	undefined,
	fixtureRunnerCatalog,
);

export function answerRelayJob(
	message: Parameters<typeof answerWithCatalog>[0],
	deps: Omit<AnswerRelayJobDeps, "catalog">,
) {
	return answerWithCatalog(message, { ...deps, catalog: fixtureRunnerCatalog });
}

export class InMemoryRunnerOrderSource extends SourceWithCatalog {
	constructor(orders?: ReadonlyMap<string, string>) {
		super(orders, fixtureRunnerCatalog);
	}
}

export function testRelayJobMessage(
	init: Parameters<typeof relayJobMessage>[0] = {},
) {
	return relayJobMessage({ inputs: [["github", HOSTED_LABEL]], ...init });
}

export function testRouteRequest(...args: Parameters<typeof routeRequest>) {
	const request = routeRequest(...args);
	const [input] = request.inputs;
	if (input) {
		input.key = "github";
		input.labels = [HOSTED_LABEL];
	}
	return request;
}

export function testMachineAdvert(
	init: Parameters<typeof machineAdvert>[0] = {},
) {
	return machineAdvert({
		labels: [ANY_MACHINE_LABEL, "Linux", "X64"],
		...init,
	});
}
