/**
 * Consumer PACT for the npm registry boundary. Two directions are checked:
 * every request the realizer emits across the full lifecycle (OIDC exchange,
 * publish, promote, observe, deprecate) is declared by an interaction, and
 * every interaction is exercised; the recorded responses are parsed by the
 * realizer exactly as served.
 */
import { readFileSync } from "node:fs";
import type { TransportRequest } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import { afterEach, describe, expect, it } from "vitest";
import {
	NPM_PACKAGE_VERSION_PRODUCT_ID,
	NpmOtpRequiredError,
	NpmVersionConflictError,
	npmResolverRegistry,
} from "../src/index.js";
import {
	digestOf,
	ID_TOKEN,
	memoryStore,
	NPM_SCENARIOS,
	options,
	type RegistryWorld,
	registryWorld,
	request,
	TARBALL,
	UNSCOPED_NAME,
	UNSCOPED_TARBALL,
	verifyRegistryWorldsHonouredPact,
} from "./support/world.js";

afterEach(verifyRegistryWorldsHonouredPact);

interface Interaction {
	readonly description: string;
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
		readonly body: JsonValue;
	};
}

// SAFETY: the pact is a checked-in document of this shape; the first test pins its identity.
const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/provider-npm-registry.pact.json", import.meta.url),
		"utf8",
	),
) as {
	consumer: { name: string };
	provider: { name: string };
	interactions: Interaction[];
};

function keySet(value: JsonValue | undefined): string[] {
	if (isJsonObject(value)) return Object.keys(value).sort();
	return [isJsonString(value) ? "string" : "other"];
}

function matches(interaction: Interaction, request: TransportRequest): boolean {
	const url = new URL(request.url);
	if (interaction.request.method !== request.method) return false;
	if (interaction.request.path !== url.pathname) return false;
	if ((interaction.request.query ?? "") !== url.search.replace(/^\?/u, ""))
		return false;
	for (const name of Object.keys(interaction.request.headers))
		if (!(name in request.headers)) return false;
	if (interaction.request.body === undefined) return request.body === undefined;
	const body: JsonValue = JSON.parse(request.body ?? "null");
	return (
		JSON.stringify(keySet(body)) ===
		JSON.stringify(keySet(interaction.request.body))
	);
}

function recorded(description: string): Interaction {
	const found = pact.interactions.find(
		(entry) => entry.description === description,
	);
	if (!found) throw new Error(`pact has no interaction ${description}`);
	return found;
}

function expectServedInOrder(
	world: RegistryWorld,
	...descriptions: string[]
): void {
	expect(world.pact.countUnmatched()).toBe(0);
	expect(world.pact.fidelityViolations()).toEqual([]);
	expect(world.requests).toHaveLength(descriptions.length);
	world.requests.forEach((entry, index) => {
		const description = descriptions[index] ?? "";
		expect(
			matches(recorded(description), entry),
			`${entry.method} ${entry.url} is not "${description}"`,
		).toBe(true);
	});
}

function resolver() {
	return npmResolverRegistry(options(memoryStore(TARBALL))).get(
		NPM_PACKAGE_VERSION_PRODUCT_ID,
	);
}

async function refused(promise: Promise<unknown> | undefined) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a refusal");
}

const NEVER_PUBLISHED = "observe a package that has never been published";
const PUBLISH = "publish version 1.2.3 with an explicit dist-tag";
const UNCACHED =
	"read the writable packument uncached (before deprecating, and to confirm any mutation)";

describe("npm registry consumer pact", () => {
	it("names the consumer and provider", () => {
		expect(pact.consumer.name).toBe("HoBoCdReconciler");
		expect(pact.provider.name).toBe("NpmCompatibleRegistry");
	});

	it("declares every request of the full lifecycle", async () => {
		const token = npmResolverRegistry(options(memoryStore(TARBALL))).get(
			NPM_PACKAGE_VERSION_PRODUCT_ID,
		);
		const oidc = npmResolverRegistry(
			options(memoryStore(UNSCOPED_TARBALL), {
				auth: "oidc-trusted-publishing",
				resolveCredential: async () => ID_TOKEN,
			}),
		).get(NPM_PACKAGE_VERSION_PRODUCT_ID);
		const fresh = registryWorld("fresh");
		const latestOnly = registryWorld("latestOnly");
		const oidcPublished = registryWorld("oidcUnscopedPublished");
		await token?.reconcile(request(), fresh.transport);
		await token?.reconcile(request({ distTag: "stable" }), fresh.transport);
		await token?.delete(request(), latestOnly.transport);
		await oidc?.read?.(
			request({
				packageName: UNSCOPED_NAME,
				artifactDigest: digestOf(UNSCOPED_TARBALL),
			}),
			oidcPublished.transport,
		);
		const seen = [fresh, latestOnly, oidcPublished].flatMap(
			(world) => world.requests,
		);
		expect(seen.map((entry) => entry.method)).toEqual([
			"GET",
			"PUT",
			"GET",
			"GET",
			"PUT",
			"GET",
			"GET",
			"PUT",
			"GET",
			"POST",
			"GET",
		]);
		for (const entry of seen)
			expect(
				pact.interactions.some((interaction) => matches(interaction, entry)),
				`${entry.method} ${entry.url} is not declared by the pact`,
			).toBe(true);
	});

	it("answers some scenario with every recorded interaction", () => {
		const answered = new Set(
			Object.values(NPM_SCENARIOS).flatMap((scenario) =>
				Object.values(scenario.answers).flatMap((answers) =>
					Object.values(answers),
				),
			),
		);
		for (const interaction of pact.interactions)
			expect(
				answered.has(interaction.description),
				`interaction "${interaction.description}" answers no scenario`,
			).toBe(true);
	});

	it("parses the recorded packument as the converged fixture version", async () => {
		const world = registryWorld("published");
		const outcome = await resolver()?.read?.(request(), world.transport);
		expectServedInOrder(
			world,
			"observe the published version and its dist-tags",
		);
		expect(outcome?.outputs).toMatchObject({
			ready: true,
			distTagVersion: "1.2.3",
		});
	});

	it("records the registry's response headers on every interaction", () => {
		for (const { description, request: sent, response } of pact.interactions) {
			expect(response.headers["content-type"], description).toBe(
				"application/json",
			);
			if (sent.method === "GET" && response.status === 200) {
				expect(response.headers["cache-control"], description).toBe(
					"public, max-age=300",
				);
				expect(response.headers.etag, description).toBeTruthy();
				expect(response.headers["cf-cache-status"], description).toBe(
					sent.query === "write=true" ? "DYNAMIC" : "HIT",
				);
			}
			if (response.status === 401)
				expect(response.headers["www-authenticate"], description).toBeTruthy();
		}
	});

	it("maps the recorded 401 Basic, Bearer challenge to a credential refusal", async () => {
		const world = registryWorld("revoked");
		const error = await refused(
			resolver()?.reconcile(request(), world.transport),
		);
		expectServedInOrder(
			world,
			NEVER_PUBLISHED,
			"publish refused: the token is invalid or lacks publish rights (401 Basic, Bearer challenge)",
		);
		expect(error).toMatchObject({ code: "RESOLVER_CREDENTIAL_MISSING" });
		expect(error).not.toBeInstanceOf(NpmOtpRequiredError);
	});

	it("maps the recorded 401 OTP challenge to the 2FA refusal", async () => {
		const world = registryWorld("otp");
		const error = await refused(
			resolver()?.reconcile(request(), world.transport),
		);
		expectServedInOrder(
			world,
			NEVER_PUBLISHED,
			"publish refused: the account enforces 2FA on writes (401 OTP challenge)",
		);
		expect(error).toBeInstanceOf(NpmOtpRequiredError);
	});

	it("resolves the recorded 403 'cannot publish over' by the uncached read that shows our bytes", async () => {
		const world = registryWorld("latestBehindCdn");
		const outcome = await resolver()?.reconcile(
			request({ distTag: "latest" }),
			world.transport,
		);
		expectServedInOrder(
			world,
			NEVER_PUBLISHED,
			"publish refused with the latest dist-tag: the version already exists (403 cannot publish over)",
			UNCACHED,
		);
		expect(outcome?.outputs).toMatchObject({ ready: true, distTag: "latest" });
		expect(outcome?.physicalId).toBe("@hobo-fixtures/widget@1.2.3");
	});

	it("refuses a version listed by the recorded wholly-unpublished packument as previously unpublished", async () => {
		const world = registryWorld("whollyUnpublished");
		const error = await refused(
			resolver()?.reconcile(request(), world.transport),
		);
		expectServedInOrder(world, "observe a package unpublished in its entirety");
		expect(error).toBeInstanceOf(NpmVersionConflictError);
		expect(error).toMatchObject({
			reason: "npm-version-previously-unpublished",
		});
	});

	it("records the fixture tarball's real integrity in the publish document", () => {
		const publish = recorded(PUBLISH);
		// SAFETY: the publish interaction body is the npm publish document shape.
		const body = publish.request.body as {
			versions: Record<string, { dist: { integrity: string } }>;
			_attachments: Record<string, { length: number }>;
		};
		// SAFETY: the observe interaction body is an npm packument.
		const served = recorded("observe the published version and its dist-tags")
			.response.body as {
			versions: Record<string, { dist: { integrity: string } }>;
		};
		expect(body.versions["1.2.3"]?.dist.integrity).toBe(
			served.versions["1.2.3"]?.dist.integrity,
		);
		expect(body._attachments["@hobo-fixtures/widget-1.2.3.tgz"]?.length).toBe(
			TARBALL.byteLength,
		);
	});
});
