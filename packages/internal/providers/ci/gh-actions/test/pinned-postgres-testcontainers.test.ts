import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Client } from "pg";
import {
	GenericContainer,
	type StartedTestContainer,
	Wait,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	parsePinnedImage,
	pinnedContainerImages,
} from "../contracts/pinned-container-images.js";
import { startContainer } from "./fixtures/start-container.js";

function dockerAvailable(): boolean {
	if (!existsSync("/var/run/docker.sock")) return false;
	return spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
}

describe.runIf(process.env.HOBO_DOCKER_LANE === "1")(
	"pinned Postgres via Testcontainers",
	() => {
		let container: StartedTestContainer | undefined;
		let connectionString = "";

		beforeAll(async () => {
			if (!dockerAvailable())
				throw new Error(
					"the Docker lane needs /var/run/docker.sock and a working docker info",
				);
			const image = parsePinnedImage(pinnedContainerImages.postgres17Alpine);
			const started = await startContainer(() =>
				new GenericContainer(image.reference)
					.withEnvironment({
						POSTGRES_DB: "pact",
						POSTGRES_USER: "pact",
						POSTGRES_PASSWORD: "local-contract-tests-only",
					})
					.withWaitStrategy(
						Wait.forLogMessage(
							/database system is ready to accept connections/,
							2,
						),
					)
					.withExposedPorts(5432),
			);
			container = started;
			connectionString = `postgresql://pact:local-contract-tests-only@${started.getHost()}:${started.getMappedPort(5432)}/pact`;
		}, 120_000);

		afterAll(async () => {
			await container?.stop();
		});

		it("accepts connections with the same credentials as compose.pact.yml", async () => {
			const client = new Client({ connectionString });
			await client.connect();
			try {
				const result = await client.query("SELECT 1 AS ok");
				expect(result.rows[0]?.ok).toBe(1);
			} finally {
				await client.end();
			}
		});
	},
);
