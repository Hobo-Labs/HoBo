import {
	guardMutations,
	parseResolveRequest,
	type ResolveOutcome,
	type ResolveRequest,
	ResolverError,
} from "@hobo/core";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { afterEach, describe, expect, it } from "vitest";
import {
	NPM_PACKAGE_VERSION_PRODUCT_ID,
	npmResolverRegistry,
} from "../src/index.js";
import {
	digestOf,
	memoryStore,
	NAME,
	type NpmScenario,
	OWNER,
	options,
	publishThenRetireWorld,
	registryWorld,
	TARBALL,
	verifyRegistryWorldsHonouredPact,
} from "./support/world.js";

afterEach(verifyRegistryWorldsHonouredPact);

function registry() {
	return npmResolverRegistry(options(memoryStore(TARBALL)));
}

function resolverOf() {
	const resolver = registry().get(NPM_PACKAGE_VERSION_PRODUCT_ID);
	if (!resolver) throw new Error("npm resolver is not registered");
	return resolver;
}

function guardedWorld(scenario: NpmScenario) {
	const world = registryWorld(scenario);
	return {
		world,
		transport: guardMutations(world.transport, NPM_PACKAGE_VERSION_PRODUCT_ID),
	};
}

function request(
	identity: {
		readonly owner?: string;
		readonly physicalId?: string | undefined;
		readonly imports?: readonly string[];
	},
	desired: Readonly<Record<string, string>> = {},
): ResolveRequest {
	const { owner, physicalId, imports } = identity;
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId: NPM_PACKAGE_VERSION_PRODUCT_ID,
			logicalId: "widget",
			...(physicalId === undefined ? undefined : { physicalId }),
		},
		desired: {
			registry: "https://registry.npmjs.org",
			packageName: NAME,
			version: "1.2.3",
			distTag: "candidate",
			artifactDigest: digestOf(TARBALL),
			...desired,
		},
		credentialRef: "vault://cd/npm/publish",
		...(owner === undefined ? undefined : { owner }),
		...(imports === undefined ? undefined : { imports: [...imports] }),
	});
}

function recordOf(outcome: ResolveOutcome | undefined): string | undefined {
	return outcome?.unproven === true ? undefined : outcome?.physicalId;
}

async function refusalCode(run: Promise<unknown>): Promise<string> {
	try {
		await run;
		return "no refusal";
	} catch (error) {
		return error instanceof ResolverError ? error.code : String(error);
	}
}

describeResourceOwnership("npm", {
	registry: registry(),
	world: () => {
		const world = publishThenRetireWorld();
		return {
			proof: "content",
			transport: world.transport,
			request: (identity) => request(identity),
			seedForeign: world.publishForeign,
			inventory: () => JSON.stringify(world.inService()),
		};
	},
});

describe("npm dist-tags", () => {
	it.each([
		[`${NAME}@candidate`, "1.2.3"],
		[`${NAME}@latest`, "1.2.4"],
		["candidate", "1.2.4"],
		[NAME, "1.2.4"],
	])(
		"with %s imported, an unrecorded tag ends at %s",
		async (name, version) => {
			const { world, transport } = guardedWorld("only124");
			const code = await refusalCode(
				resolverOf().reconcile(
					request({ owner: OWNER, imports: [name] }),
					transport,
				),
			);
			expect(code).toBe(
				version === "1.2.3" ? "no refusal" : "RESOLVER_OWNERSHIP_UNPROVEN",
			);
			expect(world.inService().tags.candidate).toBe(version);
		},
	);

	it("names in the refusal exactly what to import", async () => {
		const { transport } = guardedWorld("only124");
		await expect(
			resolverOf().reconcile(request({ owner: OWNER }), transport),
		).rejects.toThrow(`add "${NAME}@candidate" to the names`);
	});

	it("publishes a new version over the recorded one and keeps the old version", async () => {
		const { world, transport } = guardedWorld("only124");
		await resolverOf().reconcile(
			request({ owner: OWNER, physicalId: `${NAME}@1.2.4` }),
			transport,
		);
		expect(world.inService()).toMatchObject({
			versions: ["1.2.4", "1.2.3"],
			tags: { candidate: "1.2.3" },
		});
	});

	it("publishes nothing when the declared dist-tag names a version it has no record of", async () => {
		const { world, transport } = guardedWorld("only124");
		for (const physicalId of [undefined, `${NAME}@1.2.1`])
			expect(
				await refusalCode(
					resolverOf().reconcile(
						request({ owner: OWNER, physicalId }),
						transport,
					),
				),
			).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(world.mutations()).toBe(0);
	});

	it("keeps a record when a rollback or an interrupted release moves the tag to a version that already exists", async () => {
		const { world, transport } = guardedWorld("untaggedBeside124");
		const outcome = await resolverOf().reconcile(
			request({ owner: OWNER, physicalId: `${NAME}@1.2.4` }),
			transport,
		);
		expect(outcome.action).toBe("update");
		expect(recordOf(outcome)).toBe(`${NAME}@1.2.3`);
		expect(world.inService().tags.candidate).toBe("1.2.3");
	});

	it("finishes a first release that stopped before its record, without claiming the version", async () => {
		const { transport } = guardedWorld("latestAwaitingCandidate");
		const outcome = await resolverOf().reconcile(
			request({ owner: OWNER }),
			transport,
		);
		expect(outcome).toMatchObject({
			action: "adopt",
			unproven: true,
			physicalId: `${NAME}@1.2.3`,
			outputs: { ready: true },
		});
	});

	it("does not take an imported dist-tag as proof of the version it moves to", async () => {
		const { world, transport } = guardedWorld("untaggedBeside124");
		const outcome = await resolverOf().reconcile(
			request({ owner: OWNER, imports: [`${NAME}@candidate`] }),
			transport,
		);
		expect(outcome).toMatchObject({ action: "adopt", unproven: true });
		expect(world.inService().tags.candidate).toBe("1.2.3");
	});

	it.each(["reconcile", "read"] as const)(
		"deprecates nothing after a %s that only found identical bytes",
		async (operation) => {
			const { world, transport } = guardedWorld("retirable");
			const found = await resolverOf()[operation]?.(
				request({ owner: OWNER }),
				transport,
			);
			expect(found).toMatchObject({ action: "adopt", unproven: true });
			const recorded = { owner: OWNER, physicalId: recordOf(found) };
			expect(
				await refusalCode(resolverOf().delete(request(recorded), transport)),
			).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
			expect(world.mutations()).toBe(0);
			await resolverOf().delete(
				request({ owner: OWNER, imports: [`${NAME}@1.2.3`] }),
				transport,
			);
			expect(world.inService().versions).toEqual([]);
		},
	);

	it.each([
		["freshPublic", undefined, "public"],
		["only124", `${NAME}@1.2.4`, null],
	] as const)(
		"publishing %s with recorded id %s sends access %s",
		async (scenario, physicalId, access) => {
			const { world, transport } = guardedWorld(scenario);
			await resolverOf().reconcile(
				request({ owner: OWNER, physicalId }, { access: "public" }),
				transport,
			);
			expect(
				world.requests
					.filter((sent) => sent.method === "PUT")
					.map((sent) => JSON.parse(sent.body ?? "null").access),
			).toEqual([access]);
		},
	);
});
