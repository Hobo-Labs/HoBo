import { readFileSync } from "node:fs";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import { z } from "zod";

const RECORDED_QUERY = z.union([
	z.string(),
	z
		.record(z.string(), z.array(z.string()))
		.transform((query) =>
			new URLSearchParams(
				Object.entries(query).flatMap(([name, values]) =>
					values.map((value): [string, string] => [name, value]),
				),
			).toString(),
		),
]);

const RECORDED_PACT = z
	.object({
		interactions: z.array(
			z
				.object({
					request: z
						.object({ path: z.string(), query: RECORDED_QUERY.optional() })
						.loose(),
				})
				.loose(),
		),
	})
	.loose();

export function loadPackagePact(file: string): PactDocument {
	const url = new URL(`../../contracts/${file}`, import.meta.url);
	const recorded = RECORDED_PACT.parse(JSON.parse(readFileSync(url, "utf8")));
	return parsePactDocument(
		{
			...recorded,
			interactions: recorded.interactions.map((interaction) => {
				const { query, ...request } = interaction.request;
				const search = query ?? "";
				return {
					...interaction,
					request: {
						...request,
						path: search === "" ? request.path : `${request.path}?${search}`,
					},
				};
			}),
		},
		url.pathname,
	);
}

export function pactScenario(
	pact: PactDocument,
	...prefixes: readonly string[]
): PactDocument {
	return {
		...pact,
		interactions: pact.interactions.filter((interaction) =>
			prefixes.some((prefix) =>
				interaction.description.startsWith(`${prefix}: `),
			),
		),
	};
}

export type ReplayedCall = Readonly<{
	method: string;
	url: URL;
	body: string;
}>;

export function replayingFetch(world: () => PactWorld) {
	const calls: ReplayedCall[] = [];
	const replay: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const body = await request.text();
		calls.push({ method: request.method, url: new URL(request.url), body });
		return world().fetchImpl(request.url, {
			method: request.method,
			headers: request.headers,
			body: body === "" ? null : body,
		});
	};
	return { fetch: replay, calls };
}

export const requestLine = (
	request: Readonly<{ method: string; path: string }>,
): string => `${request.method} ${request.path}`;

export type PactWorlds = Readonly<{
	open(pact: PactDocument, lifecycle?: PactLifecycle): PactWorld;
	assertHonoured(): void;
}>;

export function pactWorlds(): PactWorlds {
	const opened: PactWorld[] = [];
	return {
		open(pact, lifecycle) {
			const world = pactBackedTransport(
				pact,
				lifecycle === undefined ? {} : { lifecycle },
			);
			opened.push(world);
			return world;
		},
		assertHonoured() {
			for (const world of opened.splice(0)) {
				expect(world.countUnmatched()).toBe(0);
				expect(world.fidelityViolations()).toEqual([]);
			}
		},
	};
}
