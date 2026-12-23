import { randomBytes } from "node:crypto";
import type { HttpTransport } from "@hobo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	parsePinnedImage,
	pinnedContainerImages,
} from "../contracts/pinned-container-images.js";
import { createCliDockerDriver } from "../src/isolated-worker/cli-docker-driver.js";
import {
	controllerContainerName,
	createRunnerHostResolver,
	RUNNER_CONTROLLER_CONTAINER_PREFIX,
	runnerHostResolveRequest,
} from "../src/runner-host-realizer.js";

const transport: HttpTransport = async () => {
	throw new Error("the runner-host realizer makes no HTTP call");
};

describe.runIf(process.env.HOBO_DOCKER_LANE === "1")(
	"runner-host realizer on a real Docker engine",
	() => {
		const docker = createCliDockerDriver({});
		const image = parsePinnedImage(pinnedContainerImages.postgres17Alpine);
		let controller = "";
		let started: string | undefined;

		beforeAll(async () => {
			const present = (await docker.list("hobo.ci/isolated=1")).find(
				(container) =>
					container.state === "running" &&
					container.name.startsWith(RUNNER_CONTROLLER_CONTAINER_PREFIX),
			);
			if (present) {
				controller = present.name;
				return;
			}
			controller = controllerContainerName(
				`sha256:${randomBytes(32).toString("hex")}`,
			);
			await docker.pull(image.reference);
			const { containerId } = await docker.create({
				name: controller,
				image: image.reference,
				timeoutMs: 60_000,
				env: {},
				command: ["sleep", "60"],
			});
			started = containerId;
			await docker.start(controller, containerId);
		}, 120_000);

		afterAll(async () => {
			if (started) await docker.remove(controller, started);
		});

		it("reads the running controller's digest and leaves it running", async () => {
			const resolver = createRunnerHostResolver({
				hostId: "box",
				hostKind: "box-worker",
				host: {
					containers: { ...docker, pull: async () => undefined },
					jobs: {
						leases: async () => [],
						runners: async () => [],
						observation: async () => undefined,
						pauseAdmission: async () => undefined,
						resumeAdmission: async () => undefined,
					},
				},
			});
			const observed = await resolver.read?.(
				runnerHostResolveRequest({
					campId: "hobo-ci-runners/box",
					image: image.reference,
					credentialRef: "owner://HOBO_CI_GHCR_READ_TOKEN",
				}),
				transport,
			);
			expect(observed?.outputs.containerName).toBe(controller);
			expect(
				controllerContainerName(String(observed?.outputs.controllerDigest)),
			).toBe(controller);
			expect(
				(await docker.list("hobo.ci/isolated=1")).find(
					({ name }) => name === controller,
				)?.state,
			).toBe("running");
		});
	},
);
