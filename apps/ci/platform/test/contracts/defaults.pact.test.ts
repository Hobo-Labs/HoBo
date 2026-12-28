import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCiRunnerOrder } from "@hobo/ci-gh-actions/cli-serve";
import { parseCiProjectConfig } from "@hobo/ci-gh-actions/project-config";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import base from "../../../../../.hobo/ci.json" with { type: "json" };
import hobo from "../../../../../.hobo/hobo.json" with { type: "json" };
import { integrations } from "../../src/configure.js";
import { runnerOrder } from "../../src/index.js";

const labels = {
	blacksmith: "blacksmith-2vcpu-ubuntu-2404",
	depot: "depot-ubuntu-24.04",
	namespace: "nscloud-ubuntu-24.04-amd64-2x4",
	warpbuild: "warp-ubuntu-2404-x64-2x",
	ubicloud: "ubicloud-standard-2",
	boat: "boat",
	"runs-on": "runs-on-2cpu-linux-x64",
	starsling: "starsling-ubuntu-24.04-2",
	monkci: "monkci-ubuntu-24.04-2",
	runloft: "runloft-ubuntu-24.04",
	latchkey: "latchkey-small",
	berrybox: "berrybox-2vcpu-ubuntu-2404",
	celesto: "celesto-standard",
	instabox: "instabox-medium",
	lizard: "lizard-small-ubuntu-2404",
	groundbox: "groundbox-2vcpu-ubuntu-2404",
	checklane: "checklane-2vcpu-ubuntu-2404",
	avrea: "avrea-ubuntu-24.04-2-vcpu",
	luxor: "luxor-ubuntu-small-2c-4g",
	flamewill: "flamewill-2vcpu-8gb-ubuntu-2404",
	homemade: "homemade-tiny",
	jog: "jog",
	heaven: "heaven-small",
	tuist: "tuist-linux",
};
const keys = ["fleet", "machine", "github", ...Object.keys(labels)];
const defaults = {
	runnerOrder: { steps: keys.map((key) => ({ key })) },
	integrations: Object.entries(labels).map(([provider, label]) => ({
		id: provider,
		provider,
		runsOn: [label],
		auth: { method: provider === "boat" ? "device" : "github-app" },
		enabled: true,
	})),
};

it("verifies the Station defaults consumed by GitHub Actions", async () => {
	expect({ runnerOrder, integrations }).toEqual(defaults);
	const dir = await mkdtemp(join(tmpdir(), "station-pact-"));
	try {
		const provider = "@hobo/ci-platform";
		const description = "Default runner order and hosted integrations";
		const pact = new Pact({
			consumer: "@hobo/ci-gh-actions",
			provider,
			dir,
			logLevel: "error",
		});
		await pact
			.addAsynchronousInteraction()
			.expectsToReceive(description, (builder) =>
				builder.withJSONContent(defaults),
			)
			.executeTest(
				v4SynchronousBodyHandler((message) => {
					expect(message).toEqual(defaults);
					const project = JSON.stringify(Object.assign({}, base, message));
					parseCiProjectConfig(project, undefined, hobo.relay.origin);
					expect(
						parseCiRunnerOrder(project).order?.steps.map(({ key }) => key),
					).toEqual(keys);
				}),
			);
		const files = (await readdir(dir, { recursive: true })).filter((file) =>
			file.endsWith(".json"),
		);
		expect(files).toHaveLength(1);
		await new MessageProviderPact({
			provider,
			logLevel: "error",
			pactUrls: files.map((file) => join(dir, file)),
			messageProviders: {
				[description]: () => ({ runnerOrder, integrations }),
			},
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
