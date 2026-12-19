import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { z } from "zod";

const PACT_FILE = new URL(
	"../../contracts/github-runner-release.pact.json",
	import.meta.url,
);

export const RUNNER_RELEASE_PACT: PactDocument = parsePactDocument(
	JSON.parse(readFileSync(PACT_FILE, "utf8")),
	PACT_FILE.pathname,
);

export function runnerReleaseWorld(): PactWorld {
	return pactBackedTransport(RUNNER_RELEASE_PACT);
}

export function recordedArchive(url: string): Uint8Array {
	const path = new URL(url).pathname;
	const interaction = RUNNER_RELEASE_PACT.interactions.find(
		(candidate) => candidate.request.path === path,
	);
	return new TextEncoder().encode(
		z.string().parse(interaction?.response.body, {
			error: () => `the runner release pact records no archive at ${path}`,
		}),
	);
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
