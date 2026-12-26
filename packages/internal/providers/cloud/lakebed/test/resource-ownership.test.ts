import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
} from "@hobo/core";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import probePact from "../contracts/provider-lakebed-capsule-probe.pact.json" with {
	type: "json",
};
import {
	createLakebedResolvers,
	LAKEBED_CAPSULE_PRODUCT_ID,
	type LakebedCapsuleRecord,
	type LakebedDeployHost,
} from "../src/index.js";

const DEPLOYMENT_ID = "shop-prod";
const DIGEST = `sha256:${"a".repeat(64)}`;
const OWNER = `sha256:${"a1".repeat(32)}`;
const OWNER_MARK = "a1".repeat(20);

const PROBE_PACT = parsePactDocument(
	probePact,
	"provider-lakebed-capsule-probe.pact.json",
);
const probes: PactWorld[] = [];
afterEach(() => {
	for (const probe of probes.splice(0)) {
		expect(probe.countUnmatched()).toBe(0);
		expect(probe.fidelityViolations()).toEqual([]);
	}
});

const MARK = "x-owner-mark";

type Capsules = Map<string, LakebedCapsuleRecord>;

function live(deploymentId: string, ownerMark?: string): LakebedCapsuleRecord {
	return {
		state: "live",
		deploymentId,
		url: `https://${deploymentId}.lakebed.app`,
		artifactDigest: DIGEST,
		...(ownerMark === undefined ? undefined : { ownerMark }),
	};
}

function driverHost(
	capsules: Capsules,
	transport: HttpTransport,
): LakebedDeployHost {
	return {
		async deploy({ program, ownerMark }) {
			await transport({
				method: "POST",
				authority: "create",
				url: `https://driver.test/deploy/${program.deploymentId}`,
				headers: ownerMark === undefined ? {} : { [MARK]: ownerMark },
				timeoutMs: 1_000,
				maxResponseBytes: 1_024,
			});
			return { deploymentId: program.deploymentId };
		},
		describe: async ({ deploymentId }) => capsules.get(deploymentId),
		async retire({ deploymentId }) {
			capsules.set(deploymentId, { state: "retired", deploymentId });
		},
	};
}

function fixture({ storesMark = true } = {}) {
	const capsules: Capsules = new Map();
	const over = (transport: HttpTransport): ResourceResolver => {
		const [resolver] = createLakebedResolvers({
			host: driverHost(capsules, transport),
			resolveCredential: async () => "deploy-token",
		});
		if (!resolver) throw new Error("the capsule resolver is missing");
		return resolver;
	};
	const probe = pactBackedTransport(PROBE_PACT);
	probes.push(probe);
	const transport: HttpTransport = async (request) => {
		if (request.method === "GET") return probe.transport(request);
		const url = new URL(request.url);
		const deployed = /^\/deploy\/(.+)$/u.exec(url.pathname)?.[1];
		if (deployed !== undefined)
			capsules.set(
				deployed,
				live(deployed, storesMark ? request.headers[MARK] : undefined),
			);
		return { status: 200, headers: {}, body: "" };
	};
	return { capsules, over, transport };
}

let current = fixture();

const throughTransport: ResourceResolver = {
	providerId: "lakebed",
	productId: LAKEBED_CAPSULE_PRODUCT_ID,
	reconcile: (request, transport) =>
		current.over(transport).reconcile(request, transport),
	delete: (request, transport) =>
		current.over(transport).delete(request, transport),
};

function request(identity: {
	readonly owner?: string;
	readonly physicalId?: string;
	readonly imports?: readonly string[];
}): ResolveRequest {
	const { imports, owner, physicalId } = identity;
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId: LAKEBED_CAPSULE_PRODUCT_ID,
			logicalId: "shop",
			...(physicalId === undefined ? undefined : { physicalId }),
		},
		desired: { deploymentId: DEPLOYMENT_ID, artifactDigest: DIGEST },
		credentialRef: "vault://lakebed/deploy",
		...(owner === undefined ? undefined : { owner }),
		...(imports === undefined ? undefined : { imports: [...imports] }),
	});
}

describe.each([
	{ proof: "mark" as const, storesMark: true },
	{ proof: "recorded-id" as const, storesMark: false },
])("a driver host proving ownership by $proof", ({ proof, storesMark }) => {
	describeResourceOwnership("Lakebed", {
		registry: { list: () => [throughTransport] },
		world: () => {
			const world = fixture({ storesMark });
			const { capsules } = world;
			return {
				proof,
				transport: async (sent) => world.transport(sent),
				request(identity) {
					current = world;
					return request(identity);
				},
				seedForeign() {
					capsules.set(DEPLOYMENT_ID, live(DEPLOYMENT_ID));
				},
				inventory: () =>
					JSON.stringify(
						[...capsules.values()].filter(({ state }) => state === "live"),
					),
			};
		},
	});
});

describe("Lakebed capsule creation", () => {
	const creating = (settled: () => LakebedCapsuleRecord | undefined) => {
		const marks: (string | undefined)[] = [];
		const [resolver] = createLakebedResolvers({
			host: {
				async deploy({ program, ownerMark }) {
					marks.push(ownerMark);
					return { deploymentId: program.deploymentId };
				},
				describe: async () => (marks.length === 0 ? undefined : settled()),
				retire: async () => undefined,
			},
			resolveCredential: async () => "deploy-token",
		});
		if (!resolver) throw new Error("the capsule resolver is missing");
		const { transport } = fixture();
		return {
			marks,
			reconcile: () => resolver.reconcile(request({ owner: OWNER }), transport),
		};
	};

	it("recognizes on retry a capsule that was not yet live after its deploy", async () => {
		let settled = false;
		const { marks, reconcile } = creating(() =>
			settled ? live(DEPLOYMENT_ID, marks[0]) : undefined,
		);
		await expect(reconcile()).rejects.toThrow("does not describe it live");
		settled = true;
		expect(await reconcile()).toMatchObject({
			action: "adopt",
			physicalId: DEPLOYMENT_ID,
		});
		expect(marks).toEqual([OWNER_MARK]);
	});

	it("refuses a capsule another deployment created at the same moment", async () => {
		const { reconcile } = creating(() => live(DEPLOYMENT_ID, "b2".repeat(20)));
		await expect(reconcile()).rejects.toMatchObject({
			code: "RESOLVER_OWNERSHIP_UNPROVEN",
		});
	});

	it("refuses a malformed owner mark", async () => {
		const { reconcile } = creating(() => live(DEPLOYMENT_ID, "somebody"));
		await expect(reconcile()).rejects.toMatchObject({
			code: "RESOLVER_OUTPUT_UNPARSEABLE",
		});
	});

	it("adopts an unmarked capsule the operator imported", async () => {
		const { capsules, over, transport } = fixture();
		capsules.set(DEPLOYMENT_ID, live(DEPLOYMENT_ID));
		const imported = request({ owner: OWNER, imports: [DEPLOYMENT_ID] });
		expect(await over(transport).reconcile(imported, transport)).toMatchObject({
			action: "adopt",
		});
	});
});

describe("Lakebed capsule observation", () => {
	it("refuses to read an unrecorded capsule for an owner and observes it for nobody", async () => {
		const { capsules, over, transport } = fixture();
		capsules.set(DEPLOYMENT_ID, live(DEPLOYMENT_ID));
		const read = (identity: { owner?: string }) =>
			Promise.resolve(over(transport).read?.(request(identity), transport));
		const refusal = await read({ owner: OWNER }).catch((error: Error) => error);
		expect(refusal).toBeInstanceOf(ResolverError);
		expect(refusal).toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect((await read({}))?.outputs.ready).toBe(true);
	});
});
