import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import pactJson from "../contracts/pacts/secret-version.pact.json" with {
	type: "json",
};
import { createAwsSecretsManagerPort } from "../src/index.js";

const pact = parsePactDocument(
	pactJson,
	"contracts/pacts/secret-version.pact.json",
);
const PREVIOUS = "00000000-0000-4000-8000-000000000001";
const CURRENT = "00000000-0000-4000-8000-000000000002";

const worlds: PactWorld[] = [];
function secretsManager() {
	const world = pactBackedTransport(pact);
	worlds.push(world);
	return {
		world,
		port: createAwsSecretsManagerPort({ fetch: world.fetchImpl }),
	};
}

afterEach(() => {
	for (const world of worlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

describe("AWS Secrets Manager GetSecretValue (secret-version.pact.json)", () => {
	it("reads the current version with its material and version id", async () => {
		const { port, world } = secretsManager();
		expect(await port.access("app/key")).toMatchObject({
			status: "ok",
			material: "synthetic-current-value",
			versionId: CURRENT,
			valueRef: `aws-sm://us-east-1/app/key@${CURRENT}`,
			source: "provider-federation",
		});
		expect(world.calls).toHaveLength(1);
	});

	it("reads a pinned version by its version id", async () => {
		const { port } = secretsManager();
		expect(await port.accessVersion("app/key", PREVIOUS)).toMatchObject({
			status: "ok",
			material: "synthetic-previous-value",
			versionId: PREVIOUS,
			valueRef: `aws-sm://us-east-1/app/key@${PREVIOUS}`,
		});
	});

	it("honors the provider's refusal without using the fixture backend", async () => {
		const { port } = secretsManager();
		for (const name of ["app/denied", "app/missing"])
			expect(await port.access(name)).toEqual({
				status: "denied",
				reason: "aws-sm http 400",
				code: "aws-sm-http-error",
			});
	});

	it("reports a request the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(pact);
		await createAwsSecretsManagerPort({ fetch: world.fetchImpl })
			.put("app/key", "rotated")
			.catch(() => undefined);
		expect(world.fidelityViolations()).toMatchObject([
			{
				kind: "header-mismatch",
				detail: expect.stringContaining(
					'x-amz-target: expected "secretsmanager.GetSecretValue", got "secretsmanager.PutSecretValue"',
				),
			},
		]);
	});
});
