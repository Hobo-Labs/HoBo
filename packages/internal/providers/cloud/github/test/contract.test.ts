import { readFileSync } from "node:fs";
import type { HttpTransport } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import { describe, expect, it } from "vitest";
import {
	GITHUB_PAGES_SITE_PRODUCT_ID,
	GithubPagesRefusal,
	githubResolverRegistry,
} from "../src/index.js";
import { type Exchange, recordLifecycle } from "./support/lifecycle.js";
import {
	githubWorld,
	memoryStore,
	options,
	request,
	SITE_V1,
	SITE_V2,
	snapshotKey,
} from "./support/world.js";

const PACT_URL = new URL(
	"../contracts/provider-github-pages.pact.json",
	import.meta.url,
);

interface Interaction {
	readonly description: string;
	readonly providerState: string;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly query?: string;
		readonly headers: Record<string, string>;
		readonly body?: JsonValue;
	};
	readonly response: {
		readonly status: number;
		readonly headers: Record<string, string>;
		readonly body?: JsonValue;
	};
}

interface Pact {
	consumer: { name: string };
	provider: { name: string };
	metadata: Record<string, JsonValue>;
	interactions: Interaction[];
}

function template(pathname: string): string {
	return pathname
		.replace(/\/[0-9a-f]{40}(?=\/|$)/gu, "/{sha}")
		.replace(
			/\/deployments\/[0-9]+\/statuses$/u,
			"/deployments/{deployment_id}/statuses",
		)
		.replace(
			/\/actions\/artifacts\/[0-9]+$/u,
			"/actions/artifacts/{artifact_id}",
		);
}

function bodyOf(text: string | undefined): JsonValue | undefined {
	if (text === undefined || text === "") return undefined;
	// SAFETY: JSON.parse yields a JSON value; bodies here are JSON the world or realizer wrote.
	return JSON.parse(text) as JsonValue;
}

function keys(value: JsonValue | undefined): string {
	if (isJsonObject(value)) return Object.keys(value).sort().join(",");
	return value === undefined ? "" : isJsonString(value) ? "string" : "other";
}

/** Two 403s differ only in headers: a rate limit is not a missing permission. */
function variant(status: number, headers: Record<string, string>): string {
	if (status !== 403 && status !== 429) return "";
	if (headers["retry-after"] !== undefined) return " secondary-rate-limit";
	if (headers["x-ratelimit-remaining"] === "0") return " primary-rate-limit";
	return "";
}

function keyOf(exchange: Exchange): string {
	const url = new URL(exchange.request.url);
	return `${[
		exchange.request.method,
		template(url.pathname),
		url.search,
		keys(bodyOf(exchange.request.body)),
		exchange.response.status,
	].join(" ")}${variant(exchange.response.status, exchange.response.headers)}`;
}

function interactionKey(interaction: Interaction): string {
	return `${[
		interaction.request.method,
		template(interaction.request.path),
		interaction.request.query ? `?${interaction.request.query}` : "",
		keys(interaction.request.body),
		interaction.response.status,
	].join(
		" ",
	)}${variant(interaction.response.status, interaction.response.headers)}`;
}

function declaredByKey(pact: Pact): Map<string, Interaction[]> {
	const declared = new Map<string, Interaction[]>();
	for (const entry of pact.interactions)
		declared.set(interactionKey(entry), [
			...(declared.get(interactionKey(entry)) ?? []),
			entry,
		]);
	return declared;
}

const readPact = (): Pact =>
	// SAFETY: the pact is a checked-in document of this shape; the identity test pins it.
	JSON.parse(readFileSync(PACT_URL, "utf8")) as Pact;

describe("GitHub Pages consumer pact", () => {
	it("keys snapshots by selector even when comma-joined entries collide", () => {
		const first = { a: "b,c", "a,b": "c" };
		const second = { "a,b": "c", a: "b,c" };
		expect(snapshotKey(first)).toBe(snapshotKey(second));
		expect(snapshotKey(first)).not.toBe(snapshotKey({ ...first, a: "b" }));
	});

	it("names the consumer and provider", () => {
		const pact = readPact();
		expect(pact.consumer.name).toBe("HoBoCdReconciler");
		expect(pact.provider.name).toBe("GitHubRestApi");
	});

	it("declares every request of the full lifecycle, and the lifecycle exercises every interaction", async () => {
		const declared = declaredByKey(readPact());
		const exchanges = await recordLifecycle();
		const seen = new Set(exchanges.map(keyOf));
		for (const exchange of exchanges)
			expect(
				declared.has(keyOf(exchange)),
				`${keyOf(exchange)} is not declared by the pact`,
			).toBe(true);
		for (const key of declared.keys())
			expect(seen.has(key), `interaction ${key} is never exercised`).toBe(true);
	});

	it("records the responses the realizer is tested against, verbatim", async () => {
		const declared = declaredByKey(readPact());
		for (const exchange of await recordLifecycle())
			expect(
				declared.get(keyOf(exchange))?.map((entry) => entry.response),
			).toContainEqual({
				status: exchange.response.status,
				headers: exchange.response.headers,
				...(exchange.response.body === ""
					? undefined
					: { body: bodyOf(exchange.response.body) }),
			});
	});

	it("declares header names the realizer sends, and never a credential value", async () => {
		const pact = readPact();
		const text = JSON.stringify(pact);
		expect(text).not.toMatch(/ghp_[A-Za-z0-9]/u);
		expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{4,}\./u);
		for (const exchange of await recordLifecycle()) {
			const interaction = declared(pact, exchange);
			for (const name of Object.keys(interaction.request.headers))
				expect(exchange.request.headers).toHaveProperty(name);
		}
	});

	it("parses the recorded branch observation as converged once the build is built", async () => {
		const served = new Map<string, JsonValue>();
		for (const entry of readPact().interactions)
			if (
				entry.request.method === "GET" &&
				entry.response.status === 200 &&
				!served.has(template(entry.request.path))
			)
				served.set(template(entry.request.path), entry.response.body ?? null);
		// The pact records two different heads; serve the first branch world's.
		const outcome = await githubResolverRegistry(
			options(memoryStore(...SITE_V1.blobs)),
		)
			.get(GITHUB_PAGES_SITE_PRODUCT_ID)
			?.read?.(request(), async (entry) => {
				const path = template(new URL(entry.url).pathname);
				const body = served.get(path);
				return body === undefined
					? { status: 404, headers: {}, body: "{}" }
					: { status: 200, headers: {}, body: JSON.stringify(body) };
			});
		expect(outcome?.physicalId).toBe("hobo-fixtures/site");
		expect(outcome?.outputs.treeSha).toMatch(/^[0-9a-f]{40}$/u);
	});
});

/** A typed refusal, by the pact interaction GitHub answers it with. */
interface RefusalCase {
	readonly description: string;
	readonly reason: string;
	/** Publish once first, so the refused call is the ref update. */
	readonly published?: true;
}

const REFUSALS: readonly RefusalCase[] = [
	{
		description: "read the repository with a revoked token",
		reason: "github-credential-rejected",
	},
	{
		description: "read a repository that is private or absent to the token",
		reason: "github-permission-missing",
	},
	{
		description: "read the repository with the primary rate limit exhausted",
		reason: "github-rate-limited",
	},
	{
		description: "read the repository after tripping a secondary rate limit",
		reason: "github-rate-limited",
	},
	{
		description: "upload a blob with a token that lacks contents: write",
		reason: "github-permission-missing",
	},
	{
		description: "observe that the Pages site is unpublished",
		reason: "github-pages-disabled",
	},
	{
		description: "fast-forward a publishing branch another writer moved",
		reason: "github-ref-not-fast-forward",
		published: true,
	},
];

const RATE_LIMIT_HEADERS = [
	"x-github-request-id",
	"x-github-media-type",
	"x-ratelimit-limit",
	"x-ratelimit-remaining",
	"x-ratelimit-reset",
	"x-ratelimit-resource",
	"x-ratelimit-used",
];

describe("GitHub refusals, recorded as GitHub sends them", () => {
	it("records every response with GitHub's request-id, media-type and rate-limit headers", () => {
		for (const entry of readPact().interactions)
			for (const name of RATE_LIMIT_HEADERS)
				expect(
					entry.response.headers,
					`${entry.description} lacks ${name}`,
				).toHaveProperty(name);
	});

	it("records each refusal with GitHub's error body and the headers that tell it apart", () => {
		const pact = readPact();
		for (const { description } of REFUSALS) {
			const found = pact.interactions.find(
				(entry) => entry.description === description,
			);
			expect(found, `pact lacks "${description}"`).toBeDefined();
			const response = found?.response;
			expect(response?.body).toEqual({
				message: expect.any(String),
				documentation_url: expect.stringMatching(
					/^https:\/\/docs\.github\.com\/rest/u,
				),
				status: String(response?.status),
			});
		}
		const headersOf = (description: string) =>
			pact.interactions.find((entry) => entry.description === description)
				?.response.headers ?? {};
		expect(
			headersOf("read the repository with the primary rate limit exhausted"),
		).toMatchObject({ "x-ratelimit-remaining": "0" });
		expect(
			headersOf("read the repository after tripping a secondary rate limit"),
		).toHaveProperty("retry-after");
		expect(
			headersOf("upload a blob with a token that lacks contents: write"),
		).toMatchObject({ "x-accepted-github-permissions": "contents=write" });
	});

	it("drives each recorded refusal, replayed verbatim, to its typed reason", async () => {
		const pact = readPact();
		for (const expected of REFUSALS) {
			const { description } = expected;
			const interaction = pact.interactions.find(
				(entry) => entry.description === description,
			);
			if (interaction === undefined)
				throw new Error(`pact lacks "${description}"`);
			const world = githubWorld();
			const resolver = githubResolverRegistry(
				options(memoryStore(...SITE_V1.blobs, ...SITE_V2.blobs)),
			).get(GITHUB_PAGES_SITE_PRODUCT_ID);
			if (resolver === undefined) throw new Error("resolver not registered");
			if (expected.published)
				await resolver.reconcile(request(), world.transport);
			let replayed = false;
			const transport: HttpTransport = async (entry) => {
				const url = new URL(entry.url);
				if (
					!replayed &&
					entry.method === interaction.request.method &&
					url.pathname === interaction.request.path
				) {
					replayed = true;
					return {
						status: interaction.response.status,
						headers: interaction.response.headers,
						body: JSON.stringify(interaction.response.body),
					};
				}
				return world.transport(entry);
			};
			let reason: string | undefined;
			try {
				await resolver.reconcile(
					request(expected.published ? { artifactDigest: SITE_V2.digest } : {}),
					transport,
				);
			} catch (error) {
				reason =
					error instanceof GithubPagesRefusal ? error.reason : String(error);
			}
			expect(replayed, description).toBe(true);
			expect(reason, description).toBe(expected.reason);
			world.assertPactHonoured();
		}
	});
});

function declared(pact: Pact, exchange: Exchange): Interaction {
	const found = declaredByKey(pact).get(keyOf(exchange))?.[0];
	if (!found) throw new Error(`pact has no interaction for ${keyOf(exchange)}`);
	return found;
}
