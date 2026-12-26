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
import probePact from "../contracts/provider-webernetes-station-probe.pact.json" with {
	type: "json",
};
import {
	createWebernetesResolvers,
	WEBERNETES_POD_PRODUCT_ID,
	type WebernetesStationHost,
	type WebernetesStationRecord,
} from "../src/index.js";

const STATION_ID = "shop";
const DIGEST = `sha256:${"a".repeat(64)}`;
const OWNER = `sha256:${"a1".repeat(32)}`;
const OWNER_MARK = "a1".repeat(20);

const PROBE_PACT = parsePactDocument(
	probePact,
	"provider-webernetes-station-probe.pact.json",
);
const probes: PactWorld[] = [];
afterEach(() => {
	for (const probe of probes.splice(0)) {
		expect(probe.countUnmatched()).toBe(0);
		expect(probe.fidelityViolations()).toEqual([]);
	}
});

const MARK = "x-owner-mark";

type Stations = Map<string, WebernetesStationRecord>;

function running(stationId: string, ownerMark?: string) {
	return {
		state: "running" as const,
		stationUrl: `http://127.0.0.1:4321/api/anon/host/${stationId}/`,
		claimUrl: `http://127.0.0.1:4321/api/anon/host/${stationId}/claim`,
		artifactDigest: DIGEST,
		...(ownerMark === undefined ? undefined : { ownerMark }),
	};
}

function stationHost(
	stations: Stations,
	transport: HttpTransport,
): WebernetesStationHost {
	return {
		async provision({ stationId, ownerMark }) {
			await transport({
				method: "POST",
				authority: "create",
				url: `https://host.test/provision/${stationId}`,
				headers: ownerMark === undefined ? {} : { [MARK]: ownerMark },
				timeoutMs: 1_000,
				maxResponseBytes: 1_024,
			});
			const { stationUrl, claimUrl } = running(stationId);
			return { stationUrl, claimUrl };
		},
		describe: async ({ stationId }) => stations.get(stationId),
		async release({ stationId }) {
			stations.set(stationId, { state: "released" });
		},
	};
}

function fixture({ storesMark = true } = {}) {
	const stations: Stations = new Map();
	const over = (transport: HttpTransport): ResourceResolver => {
		const [resolver] = createWebernetesResolvers({
			host: stationHost(stations, transport),
		});
		if (!resolver) throw new Error("the station resolver is missing");
		return resolver;
	};
	const probe = pactBackedTransport(PROBE_PACT);
	probes.push(probe);
	const transport: HttpTransport = async (request) => {
		if (request.method === "GET") return probe.transport(request);
		const url = new URL(request.url);
		const provisioned = /^\/provision\/(.+)$/u.exec(url.pathname)?.[1];
		if (provisioned !== undefined)
			stations.set(
				provisioned,
				running(provisioned, storesMark ? request.headers[MARK] : undefined),
			);
		return { status: 200, headers: {}, body: "" };
	};
	return { stations, over, transport };
}

let current = fixture();

const throughTransport: ResourceResolver = {
	providerId: "webernetes",
	productId: WEBERNETES_POD_PRODUCT_ID,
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
			productId: WEBERNETES_POD_PRODUCT_ID,
			logicalId: "shop",
			...(physicalId === undefined ? undefined : { physicalId }),
		},
		desired: { stationId: STATION_ID, artifactDigest: DIGEST },
		credentialRef: "local://webernetes/none",
		...(owner === undefined ? undefined : { owner }),
		...(imports === undefined ? undefined : { imports: [...imports] }),
	});
}

describe.each([
	{ proof: "mark" as const, storesMark: true },
	{ proof: "recorded-id" as const, storesMark: false },
])("a station host proving ownership by $proof", ({ proof, storesMark }) => {
	describeResourceOwnership("Webernetes", {
		registry: { list: () => [throughTransport] },
		world: () => {
			const world = fixture({ storesMark });
			const { stations } = world;
			return {
				proof,
				transport: async (sent) => world.transport(sent),
				request(identity) {
					current = world;
					return request(identity);
				},
				seedForeign() {
					stations.set(STATION_ID, running(STATION_ID));
				},
				inventory: () =>
					JSON.stringify(
						[...stations.values()].filter(({ state }) => state === "running"),
					),
			};
		},
	});
});

describe("Webernetes station creation", () => {
	const creating = (settled: () => WebernetesStationRecord | undefined) => {
		const marks: (string | undefined)[] = [];
		const [resolver] = createWebernetesResolvers({
			host: {
				async provision({ stationId, ownerMark }) {
					marks.push(ownerMark);
					const { stationUrl, claimUrl } = running(stationId);
					return { stationUrl, claimUrl };
				},
				describe: async () => (marks.length === 0 ? undefined : settled()),
				release: async () => undefined,
			},
		});
		if (!resolver) throw new Error("the station resolver is missing");
		const { transport } = fixture();
		return {
			marks,
			reconcile: () => resolver.reconcile(request({ owner: OWNER }), transport),
		};
	};

	it("recognizes on retry a station that was not yet running after its provision", async () => {
		let settled = false;
		const { marks, reconcile } = creating(() =>
			settled ? running(STATION_ID, marks[0]) : undefined,
		);
		await expect(reconcile()).rejects.toThrow("does not describe it running");
		settled = true;
		expect(await reconcile()).toMatchObject({
			action: "adopt",
			physicalId: STATION_ID,
		});
		expect(marks).toEqual([OWNER_MARK]);
	});

	it("refuses a station another deployment created at the same moment", async () => {
		const { reconcile } = creating(() => running(STATION_ID, "b2".repeat(20)));
		await expect(reconcile()).rejects.toMatchObject({
			code: "RESOLVER_OWNERSHIP_UNPROVEN",
		});
	});

	it("refuses a malformed owner mark", async () => {
		const { reconcile } = creating(() => running(STATION_ID, "somebody"));
		await expect(reconcile()).rejects.toMatchObject({
			code: "RESOLVER_OUTPUT_UNPARSEABLE",
		});
	});

	it("adopts an unmarked station the operator imported", async () => {
		const { stations, over, transport } = fixture();
		stations.set(STATION_ID, running(STATION_ID));
		const imported = request({ owner: OWNER, imports: [STATION_ID] });
		expect(await over(transport).reconcile(imported, transport)).toMatchObject({
			action: "adopt",
		});
	});
});

describe("Webernetes station observation", () => {
	it("refuses to read an unrecorded station for an owner and observes it for nobody", async () => {
		const { stations, over, transport } = fixture();
		stations.set(STATION_ID, running(STATION_ID));
		const read = (identity: { owner?: string }) =>
			Promise.resolve(over(transport).read?.(request(identity), transport));
		const refusal = await read({ owner: OWNER }).catch((error: Error) => error);
		expect(refusal).toBeInstanceOf(ResolverError);
		expect(refusal).toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect((await read({}))?.outputs.ready).toBe(true);
	});
});
