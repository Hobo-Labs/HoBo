import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

const PACT_PATH = fileURLToPath(
	new URL(
		"../../contracts/provider-aws-s3-dynamodb.pact.json",
		import.meta.url,
	),
);
export const S3_DYNAMODB_PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

export function trackS3DynamoDbWorlds(): () => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return () => {
		const world = pactBackedTransport(S3_DYNAMODB_PACT);
		worlds.push(world);
		return world;
	};
}
