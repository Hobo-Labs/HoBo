import { readFileSync } from "node:fs";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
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

export const requestLine = (
	request: Readonly<{ method: string; path: string }>,
): string => `${request.method} ${request.path}`;
