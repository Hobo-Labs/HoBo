import { decideRunnerRoute } from "@hobo/ci-core/runner-order";
import { parseCiRunnerOrder } from "@hobo/ci-gh-actions/cli-serve";
import { parseCiProjectConfig } from "@hobo/ci-gh-actions/project-config";
import {
	HOSTED_RUNNER_PROVIDERS,
	relayRouteRequest,
	runnerLabelForSize,
} from "@hobo/ci-runner-catalog/runner-order";
import { testRelayJobMessage } from "@hobo/ci-runner-catalog/runner-order-testing";
import { expect, it } from "vitest";
import base from "../../../.hobo/ci.json" with { type: "json" };
import hobo from "../../../.hobo/hobo.json" with { type: "json" };
import pact from "../contracts/defaults.pact.json" with { type: "json" };
import { integrations } from "../src/configure.js";
import { runnerOrder } from "../src/index.js";

const project = JSON.stringify({
	...base,
	runnerOrder,
	integrations,
});
const parsedOrder = parseCiRunnerOrder(project);

it("reads the Station defaults through the project and runner order schemas", () => {
	expect({ runnerOrder, integrations }).toEqual(
		pact.interactions[0]?.contents.content,
	);
	expect(() =>
		parseCiProjectConfig(project, undefined, hobo.relay.origin),
	).not.toThrow();
	expect(integrations.map(({ provider }) => provider)).toEqual([
		...HOSTED_RUNNER_PROVIDERS,
	]);
	expect(parsedOrder.source).toBe("committed");
	expect(parsedOrder.order?.steps.map(({ key }) => ({ key }))).toEqual(
		runnerOrder.steps,
	);
});

it.each(HOSTED_RUNNER_PROVIDERS)("routes auto on %s", (key) => {
	const label = runnerLabelForSize(key, 2, 9001);
	if (!label || !parsedOrder.order)
		throw new Error("Missing runner label or order");
	const request = relayRouteRequest(
		testRelayJobMessage({ inputs: [[key, "auto"]] }),
	);
	expect(decideRunnerRoute(parsedOrder.order, request)).toMatchObject({
		outcome: "routed",
		step: key,
		runner: label,
	});
});

const relayRunnerExamples = {
	blacksmith: "blacksmith-2vcpu-ubuntu-2404",
	depot: "depot-ubuntu-24.04",
	namespace: "namespace-profile-default",
	warpbuild: "warp-ubuntu-latest-x64-2x",
	ubicloud: "ubicloud-standard-2",
	boat: "boat",
	"runs-on": "runs-on=9001/runner=2cpu-linux-x64",
	starsling: "starsling-ubuntu-24.04-2",
	monkci: "monkci-ubuntu-24.04-2",
	runloft: "runloft-ubuntu-24.04",
	latchkey: "latchkey-small",
	berrybox: "berrybox-2vcpu-ubuntu-2404",
	celesto: "celesto-standard",
	instabox: "instabox-medium",
	lizard: "lizard-medium-ubuntu-2404",
	groundbox: "groundbox-4vcpu",
	checklane: "checklane-4vcpu",
	avrea: "avrea-ubuntu-24.04-4-vcpu",
	luxor: "luxor-ubuntu-medium-4c-8g",
	flamewill: "flamewill-4vcpu-16gb-ubuntu-2404",
	homemade: "homemade-small",
	jog: "jog-4vcpu",
	heaven: "heaven-4vcpu-ubuntu-2404",
	tuist: "tuist-macos",
};

it("includes every RelayRunner v1 provider after the existing HoBo defaults", () => {
	expect(runnerOrder.steps.map(({ key }) => key)).toEqual([
		"fleet",
		"machine",
		"github",
		...Object.keys(relayRunnerExamples),
	]);
});

it.each(Object.entries(relayRunnerExamples))(
	"routes the RelayRunner %s example",
	(key, label) => {
		if (!parsedOrder.order) throw new Error(parsedOrder.problem);
		const request = relayRouteRequest(
			testRelayJobMessage({ inputs: [[key, label]] }),
		);
		expect(decideRunnerRoute(parsedOrder.order, request)).toMatchObject({
			outcome: "routed",
			step: key,
			runner: label,
		});
	},
);

it.each(["berrybox", "jog", "heaven"] as const)(
	"skips %s for public repositories",
	(key) => {
		if (!parsedOrder.order) throw new Error(parsedOrder.problem);
		const request = relayRouteRequest(
			testRelayJobMessage({
				private: false,
				inputs: [[key, relayRunnerExamples[key]]],
			}),
		);
		expect(decideRunnerRoute(parsedOrder.order, request).outcome).toBe("none");
	},
);
