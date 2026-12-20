import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type EnvironmentValues,
	environmentOverlay,
	type OverlayScope,
} from "@hobo/core/scoped-overlay";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { z } from "zod";

const PACT_PATH = fileURLToPath(
	new URL("../../contracts/github-graphql-relay.pact.json", import.meta.url),
);
const PactFile = z.looseObject({
	interactions: z.array(
		z.looseObject({
			providerStates: z.array(z.object({ name: z.string() })),
		}),
	),
});
const recorded = PactFile.parse(JSON.parse(readFileSync(PACT_PATH, "utf8")));

export const GITHUB_STATES = {
	idle: "hobo-labs/hobo defaults to main and has no labelled pull request",
	waiting: "pull request 1 waits behind a main that moved on",
	renamed: "hobo-labs/hobo renamed its default branch to trunk",
} as const;
export type GithubState = (typeof GITHUB_STATES)[keyof typeof GITHUB_STATES];

export const RECORDED_INSTALLATION_TOKEN = "token-for-42";
export const RECORDED_COMMITS = {
	seed: "df2b99257d69f04b635a9fe07bc9bc491462fbaa",
	pr1: "71a74f07f1bc20a9753ab5983a57de4f1a09610d",
	movedMain: "d37f7b0286decfb18052c28522788942f9fbbee3",
	resolution: "8057d2e407d68efb8f64fd64b89a5f65a079fce4",
} as const;

const RECORDED_COMMIT_DATE = "1794312000 +0000";
const COMMIT_DATE_VARIABLES = [
	"GIT_AUTHOR_DATE",
	"GIT_COMMITTER_DATE",
] as const;

export function githubInState(state: GithubState): PactWorld {
	const interactions = recorded.interactions.filter((interaction) =>
		interaction.providerStates.some((entry) => entry.name === state),
	);
	return pactBackedTransport(
		parsePactDocument({ ...recorded, interactions }, `${PACT_PATH} (${state})`),
	);
}

export function trackGithubWorlds(): (state: GithubState) => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return (state) => {
		const world = githubInState(state);
		worlds.push(world);
		return world;
	};
}

export function commitAtRecordedDates(): void {
	let recorded: OverlayScope<EnvironmentValues> | undefined;
	beforeAll(() => {
		recorded = environmentOverlay().open(
			Object.fromEntries(
				COMMIT_DATE_VARIABLES.map((name) => [name, RECORDED_COMMIT_DATE]),
			),
		);
	});
	afterAll(() => {
		recorded?.close();
	});
}

const Sent = z.object({
	query: z.string(),
	variables: z.record(z.string(), z.string()),
});

export function sentOperations(world: PactWorld) {
	return world.calls.map((call) => ({
		authorization: call.headers?.authorization,
		...Sent.parse(call.body),
	}));
}
