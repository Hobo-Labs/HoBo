import type { JsonObject } from "@hobo/core/json";
import { pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it, vi } from "vitest";
import { createDepotCatalogEntry } from "../src/catalog-entry.js";
import {
	createDepotClient,
	DepotApiError,
	type DepotClientOptions,
	DepotCredentialsMissingError,
	ownerDepotTokenProvider,
} from "../src/depot-client.js";
import {
	DEPOT_BUILD_API_PACT,
	DEPOT_PACT_PROJECT_ID,
	DEPOT_PACT_REVOKED_TOKEN,
	DEPOT_PACT_RUNNING_BUILD_ID,
	DEPOT_PACT_TOKEN,
	DEPOT_PACT_UNSPECIFIED_BUILD_ID,
	replaceFirstAnswers,
	trackDepotPactWorlds,
} from "./support/pact-depot.js";

const pactWorld = trackDepotPactWorlds();

function owner(token: () => string | undefined, asked: string[] = []) {
	return {
		async resolve(ref: string) {
			asked.push(ref);
			const value = token();
			if (value === undefined) throw new Error(`${ref} is not in the store`);
			return { token: value };
		},
	};
}

describe("ownerDepotTokenProvider", () => {
	it("resolves owner://DEPOT_PROJECT_TOKEN through the owner's store", async () => {
		const asked: string[] = [];
		const provider = ownerDepotTokenProvider(owner(() => "from-store", asked));
		expect(await provider()).toBe("from-store");
		expect(asked).toEqual(["owner://DEPOT_PROJECT_TOKEN"]);
	});

	it("throws a typed gate when the store has no token, naming the owner store", async () => {
		const error = await ownerDepotTokenProvider(owner(() => undefined))().then(
			() => undefined,
			(caught: Error) => caught,
		);
		expect(error).toBeInstanceOf(DepotCredentialsMissingError);
		expect(error).toMatchObject({
			message: expect.stringMatching(
				/owner:\/\/DEPOT_PROJECT_TOKEN.*choose_secret_store/u,
			),
		});
	});

	it("treats an empty token as absent", async () => {
		await expect(
			ownerDepotTokenProvider(owner(() => ""))(),
		).rejects.toBeInstanceOf(DepotCredentialsMissingError);
	});

	it("never reads the token from the process environment", async () => {
		vi.stubEnv("DEPOT_PROJECT_TOKEN", "ambient");
		try {
			await expect(
				ownerDepotTokenProvider(owner(() => undefined))(),
			).rejects.toBeInstanceOf(DepotCredentialsMissingError);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("re-resolves on every call", async () => {
		let stored = "first";
		const provider = ownerDepotTokenProvider(owner(() => stored));
		expect(await provider()).toBe("first");
		stored = "second";
		expect(await provider()).toBe("second");
	});
});

function connectError(status: number, code: string, message: string) {
	return () =>
		new Response(JSON.stringify({ code, message }), {
			status,
			headers: { "content-type": "application/json" },
		});
}

function okBody(body: JsonObject) {
	return () =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
}

function pactClient(
	options: {
		readonly faults?: readonly (() => Response)[];
		readonly token?: () => Promise<string>;
		readonly baseUrl?: string;
	} = {},
) {
	const world = pactWorld();
	const urls: string[] = [];
	const answer = replaceFirstAnswers(world, options.faults ?? []);
	const clientOptions: DepotClientOptions = {
		projectId: DEPOT_PACT_PROJECT_ID,
		token: options.token ?? (async () => DEPOT_PACT_TOKEN),
		fetch: (url, init) => {
			urls.push(url);
			return answer(url, init);
		},
	};
	const client = createDepotClient(
		options.baseUrl === undefined
			? clientOptions
			: { ...clientOptions, baseUrl: options.baseUrl },
	);
	return { client, world, urls };
}

describe("createBuild against the hand-authored Depot pact", () => {
	it("returns the build id and per-build token", async () => {
		const { client } = pactClient();
		expect(await client.createBuild()).toEqual({
			buildId: DEPOT_PACT_RUNNING_BUILD_ID,
			buildToken: "depot-pact-build-token",
		});
	});

	it("posts the project id to the build execution service's CreateBuild method", async () => {
		const { client, world, urls } = pactClient();
		await client.createBuild();
		expect(urls).toEqual([
			"https://api.depot.dev/depot.build.v1.BuildService/CreateBuild",
		]);
		expect(world.calls[0]).toMatchObject({
			method: "POST",
			body: { projectId: DEPOT_PACT_PROJECT_ID },
		});
	});

	it("carries the brokered token as a bearer", async () => {
		const { client, world } = pactClient();
		await client.createBuild();
		expect(world.calls[0]?.headers?.authorization).toBe(
			`Bearer ${DEPOT_PACT_TOKEN}`,
		);
	});

	it("asks the token provider on every call, never caching", async () => {
		let issued = 0;
		const { client } = pactClient({
			token: async () => {
				issued += 1;
				return DEPOT_PACT_TOKEN;
			},
		});
		await client.createBuild();
		await client.createBuild();
		expect(issued).toBe(2);
	});

	it("refuses a 200 response missing the build id or token", async () => {
		for (const body of [
			{},
			{ buildId: "b-1" },
			{ buildToken: "t-1" },
			{ buildId: "", buildToken: "t-1" },
		]) {
			const { client } = pactClient({ faults: [okBody(body)] });
			await expect(client.createBuild()).rejects.toBeInstanceOf(DepotApiError);
		}
	});

	it("reports that refusal as a 200, because the transport succeeded", async () => {
		const { client } = pactClient({ faults: [okBody({})] });
		await expect(client.createBuild()).rejects.toMatchObject({
			status: 200,
			message: expect.stringContaining("missing buildId/buildToken"),
		});
	});
});

describe("getBuild against the hand-authored Depot pact", () => {
	it("asks the build records service and returns the reported id and status", async () => {
		const { client, world, urls } = pactClient();
		expect(await client.getBuild(DEPOT_PACT_RUNNING_BUILD_ID)).toEqual({
			buildId: DEPOT_PACT_RUNNING_BUILD_ID,
			status: "running",
		});
		expect(urls).toEqual([
			"https://api.depot.dev/depot.core.v1.BuildService/GetBuild",
		]);
		expect(world.calls[0]?.body).toEqual({
			buildId: DEPOT_PACT_RUNNING_BUILD_ID,
		});
	});

	it("reports an unknown status when Depot omits an unspecified one", async () => {
		const { client } = pactClient();
		expect(await client.getBuild(DEPOT_PACT_UNSPECIFIED_BUILD_ID)).toEqual({
			buildId: DEPOT_PACT_UNSPECIFIED_BUILD_ID,
			status: "unknown",
		});
	});

	it("knows neither status nor id from an answer without a build", async () => {
		const { client } = pactClient({ faults: [okBody({ builds: [] })] });
		expect(await client.getBuild(DEPOT_PACT_RUNNING_BUILD_ID)).toEqual({
			buildId: DEPOT_PACT_RUNNING_BUILD_ID,
			status: "unknown",
		});
	});

	it("falls back to the requested id when the response omits one", async () => {
		const { client } = pactClient({
			faults: [okBody({ build: { status: "STATUS_RUNNING" } })],
		});
		expect(await client.getBuild(DEPOT_PACT_RUNNING_BUILD_ID)).toEqual({
			buildId: DEPOT_PACT_RUNNING_BUILD_ID,
			status: "running",
		});
	});

	it("reports an unknown status for a value outside the status enum", async () => {
		const { client } = pactClient({
			faults: [
				okBody({ build: { buildId: DEPOT_PACT_RUNNING_BUILD_ID, status: 7 } }),
			],
		});
		expect((await client.getBuild(DEPOT_PACT_RUNNING_BUILD_ID)).status).toBe(
			"unknown",
		);
	});
});

describe("transport failures", () => {
	it("raises a typed API error for the documented unauthenticated refusal", async () => {
		const { client } = pactClient({
			token: async () => DEPOT_PACT_REVOKED_TOKEN,
		});
		await expect(client.createBuild()).rejects.toMatchObject({
			name: "DepotApiError",
			status: 401,
			message: expect.stringContaining("unauthenticated"),
		});
	});

	it("raises a typed API error carrying the status", async () => {
		for (const [status, code] of [
			[400, "invalid_argument"],
			[403, "permission_denied"],
			[429, "resource_exhausted"],
			[500, "internal"],
			[503, "unavailable"],
		] as const) {
			const { client } = pactClient({
				faults: [connectError(status, code, "denied")],
			});
			const error = await client.createBuild().catch((caught) => caught);
			expect(error).toBeInstanceOf(DepotApiError);
			expect(error).toMatchObject({ status });
		}
	});

	it("includes the response body and the URL in the message", async () => {
		const { client } = pactClient({
			faults: [
				connectError(403, "permission_denied", "project quota exceeded"),
			],
		});
		const error = await client.createBuild().catch((caught: Error) => caught);
		expect(error.message).toContain("project quota exceeded");
		expect(error.message).toContain("CreateBuild");
		expect(error.message).toContain("403");
	});
});

describe("base URL", () => {
	it("defaults to the Depot API", async () => {
		const { client, urls } = pactClient();
		await client.createBuild();
		expect(urls[0]?.startsWith("https://api.depot.dev/")).toBe(true);
	});

	it("honours an override and strips a trailing slash", async () => {
		const { client, urls } = pactClient({
			baseUrl: "https://depot.internal/",
		});
		await client.createBuild();
		expect(urls).toEqual([
			"https://depot.internal/depot.build.v1.BuildService/CreateBuild",
		]);
	});
});

describe("Depot client against the hand-authored pact: negative control", () => {
	it("reports a CreateBuild body the pact does not record", async () => {
		const world = pactBackedTransport(DEPOT_BUILD_API_PACT);
		const client = createDepotClient({
			projectId: "proj-unrecorded",
			token: async () => DEPOT_PACT_TOKEN,
			fetch: world.fetchImpl,
		});
		await client.createBuild();
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toMatchObject([
			{
				kind: "body-mismatch",
				method: "POST",
				path: "/depot.build.v1.BuildService/CreateBuild",
			},
		]);
	});
});

describe("capability manifest", () => {
	it("publishes the well-known capability and cost documents", async () => {
		// The manifest is what a cost-aware dispatcher ranks this runner on. A
		// published set missing either document would make it unrankable while
		// still appearing available.
		const entry = createDepotCatalogEntry();
		const manifest = entry.capabilityManifest();
		expect(manifest.published).toHaveProperty(
			"/.well-known/capability-manifest/capabilities.json",
		);
		expect(manifest.published).toHaveProperty(
			"/.well-known/capability-manifest/cost.json",
		);
	});

	it("parses the published documents into the manifest's own fields", async () => {
		// So a consumer reads structured data rather than re-parsing JSON that
		// the manifest already holds. The two must agree, since a disagreement
		// would let a reader draw opposite conclusions from one manifest.
		const manifest = createDepotCatalogEntry().capabilityManifest();
		expect(manifest.capabilities).toEqual(
			JSON.parse(
				manifest.published[
					"/.well-known/capability-manifest/capabilities.json"
				],
			),
		);
		expect(manifest.cost).toEqual(
			JSON.parse(
				manifest.published["/.well-known/capability-manifest/cost.json"],
			),
		);
	});

	it("names the provider", async () => {
		expect(
			createDepotCatalogEntry().capabilityManifest().providerId,
		).toBeDefined();
	});

	it("copies the published map rather than exposing the shared one", async () => {
		// `{ ...published }`. A caller that mutated the returned map could change
		// what every later manifest reports.
		const first = createDepotCatalogEntry().capabilityManifest();
		Reflect.set(first.published, "/injected", "x");
		const second = createDepotCatalogEntry().capabilityManifest();
		expect(second.published).not.toHaveProperty("/injected");
	});
});
