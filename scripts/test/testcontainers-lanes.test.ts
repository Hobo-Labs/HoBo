import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	type DockerLaneScript,
	importsTestcontainers,
	repositoryDockerLaneScripts,
	repositoryTestcontainersSuites,
	type TestcontainersSuite,
	testcontainersLaneViolations,
} from "../ci/testcontainers-lanes.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("**/package.json", "**/*.ts");

const ROOT = join(import.meta.dirname, "../..");

const suite: TestcontainersSuite = {
	path: "packages/internal/providers/ci/example/test/live.test.ts",
	packageName: "@hobo/ci-example",
	packagePath: "packages/internal/providers/ci/example",
	source:
		'import { GenericContainer } from "testcontainers";\ndescribe.runIf(process.env.HOBO_DOCKER_LANE === "1")("live", () => {});\n',
};

const dockerLane: DockerLaneScript = {
	id: "example-docker",
	docker: true,
	script:
		"#!/usr/bin/env bash\nexport HOBO_DOCKER_LANE=1\npnpm exec turbo run test --filter=@hobo/ci-example -- test/live.test.ts\n",
};

describe("Testcontainers suites run only in Docker lanes", () => {
	it("holds for every suite in the repository", () => {
		const suites = repositoryTestcontainersSuites(ROOT);
		assert.ok(
			suites.some((found) =>
				found.path.endsWith("test/pinned-postgres-testcontainers.test.ts"),
			),
			"the scan found no Testcontainers suite",
		);
		assert.deepEqual(
			testcontainersLaneViolations(suites, repositoryDockerLaneScripts(ROOT)),
			[],
		);
	});

	it("accepts a gated suite that a Docker lane runs", () => {
		assert.deepEqual(testcontainersLaneViolations([suite], [dockerLane]), []);
	});

	it("rejects a suite no Docker lane runs", () => {
		assert.deepEqual(testcontainersLaneViolations([suite], []), [
			`${suite.path}: imports testcontainers, but no Docker lane runs it`,
		]);
	});

	it("rejects a suite gated only on the Docker socket", () => {
		const ungated = {
			...suite,
			source:
				'import { GenericContainer } from "testcontainers";\ndescribe.runIf(existsSync("/var/run/docker.sock"))("live", () => {});\n',
		};
		assert.deepEqual(testcontainersLaneViolations([ungated], [dockerLane]), [
			`${suite.path}: not gated on a variable its Docker lane exports, so workspace shards start it`,
		]);
	});

	it("rejects a lane that runs the suite without needs.docker", () => {
		assert.deepEqual(
			testcontainersLaneViolations(
				[suite],
				[{ ...dockerLane, id: "plain", docker: false }],
			),
			[
				`${suite.path}: lane plain runs this Testcontainers suite without needs.docker`,
				`${suite.path}: imports testcontainers, but no Docker lane runs it`,
			],
		);
	});

	it("does not count a lane that names the file for another package", () => {
		assert.deepEqual(
			testcontainersLaneViolations(
				[suite],
				[
					{
						...dockerLane,
						script: dockerLane.script.replace(
							"@hobo/ci-example",
							"@hobo/other",
						),
					},
				],
			),
			[`${suite.path}: imports testcontainers, but no Docker lane runs it`],
		);
	});

	it("recognizes static and dynamic imports only", () => {
		assert.equal(
			importsTestcontainers('import { Wait } from "testcontainers";'),
			true,
		);
		assert.equal(importsTestcontainers('await import("testcontainers")'), true);
		assert.equal(
			importsTestcontainers('const name = "testcontainers";'),
			false,
		);
	});
});
