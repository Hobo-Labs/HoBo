import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
	HttpTransport,
	ResolveRequest,
	ResourceMutationJournal,
} from "@hobo/core";
import { ResourceMutationNotSentError } from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	VERCEL_BLOB_PRODUCT_ID,
	vercelResolverRegistry,
} from "../src/index.js";

const BLOB_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-vercel-blob-storage.pact.json",
		import.meta.url,
	),
);
const BLOB_PACT = parsePactDocument(
	JSON.parse(readFileSync(BLOB_PACT_PATH, "utf8")),
	BLOB_PACT_PATH,
);

const team = "team_hobo";
const projectId = "prj_hobo";
const QUERY = `?teamId=${team}`;
const PROJECT = `GET /v9/projects/${projectId}${QUERY}`;
const LIST = `GET /v1/storage/stores${QUERY}`;
const READ = `GET /v1/storage/stores/store_1${QUERY}`;
const CREATE = `POST /v1/storage/stores/blob${QUERY}`;
const CONNECT = `POST /v1/storage/stores/store_1/connections${QUERY}`;
const CONNECTION = `/v1/storage/stores/store_1/connections/conn_1${QUERY}`;
const STORE_PATH = `/v1/storage/stores/blob/store_1${QUERY}`;
const PROJECT_GONE = "read a pinned project the team no longer has";
const UNCONNECTED = "read the Blob store before it is connected";
const OTHERS_ONLY = "read the Blob store connected only to another project";
const STORE_ANSWERS = {
	created: {
		[LIST]: "list the team's stores holding an unconnected Blob store",
		[READ]: UNCONNECTED,
	},
	connected: {
		[LIST]: "list the team's stores holding the connected Blob store",
		[READ]: "read the Blob store connected for production",
	},
	expanded: {
		[READ]: "read the Blob store connected for preview and production",
	},
	empty: { [READ]: UNCONNECTED },
	absent: {
		[LIST]: "list the team's stores before any exists",
		[READ]: "read a Blob store that is not there",
	},
	ambiguous: {
		[LIST]:
			"list the team's stores holding two Blob stores with the requested name",
	},
	integration: {
		[LIST]:
			"list the team's stores holding an integration store with the requested name",
		[READ]: "read an integration store with the requested name",
	},
	relocated: {
		[LIST]: "list the team's stores holding the Blob store in another region",
		[READ]: "read the Blob store in another region",
	},
	tokened: {
		[LIST]:
			"list the team's stores holding a Blob store connected with a read-write token",
		[READ]: "read the Blob store connected with a read-write token",
	},
	foreign: {
		[LIST]: "list the team's stores holding a Blob store another account owns",
		[READ]: "read a Blob store another account owns",
	},
	occupied: { [READ]: "read the connected Blob store holding an object" },
	shared: {
		[READ]: "read the Blob store connected to this and another project",
	},
	others: { [READ]: OTHERS_ONLY },
	retired: {
		[PROJECT]: PROJECT_GONE,
		[LIST]: "list the team's stores before any exists",
		[READ]: "read a Blob store that is not there",
	},
	orphaned: { [PROJECT]: PROJECT_GONE, [READ]: UNCONNECTED },
	orphanedWithData: {
		[PROJECT]: PROJECT_GONE,
		[READ]: "read the unconnected Blob store holding objects",
	},
	orphanedShared: { [PROJECT]: PROJECT_GONE, [READ]: OTHERS_ONLY },
};
type StoreState = keyof typeof STORE_ANSWERS;

function lifecycle(
	initial: StoreState,
	transitions: Readonly<Record<string, StoreState>> = {},
): PactLifecycle {
	return {
		initial,
		created: "created",
		creates: [CREATE],
		answers: STORE_ANSWERS,
		transitions: { [CREATE]: "created", ...transitions },
	};
}

const request = (
	environments = ["production"],
	overrides: Partial<ResolveRequest> = {},
): ResolveRequest => ({
	ref: {
		slot: "bucket",
		productId: VERCEL_BLOB_PRODUCT_ID,
		logicalId: "ci-cache",
		...overrides.ref,
	},
	desired: {
		name: "hobo-ci-cache",
		region: "iad1",
		access: "private",
		projectId,
		environments,
		operationId: "operation-1",
		...overrides.desired,
	},
	credentialRef: "hobo-token://vercel/deploy",
	...(overrides.observed ? { observed: overrides.observed } : undefined),
});
function journal(): ResourceMutationJournal {
	const entries = new Map<
		string,
		{ digest: string; status: "claimed" | "acknowledged" | "uncertain" }
	>();
	return {
		persistence: "durable-cas",
		async claim({ mutationId, requestDigest }) {
			const prior = entries.get(mutationId);
			if (prior) {
				if (prior.digest !== requestDigest) throw new Error("digest conflict");
				return {
					status:
						prior.status === "acknowledged" ? "acknowledged" : "uncertain",
				};
			}
			entries.set(mutationId, { digest: requestDigest, status: "claimed" });
			return { status: "claimed" };
		},
		async acknowledge(id, digest) {
			entries.set(id, { digest, status: "acknowledged" });
		},
		async uncertain(id, digest) {
			entries.set(id, { digest, status: "uncertain" });
		},
	};
}
function blobResolver() {
	const resolver = vercelResolverRegistry({
		teamId: team,
		resolveCredential: async () => "test-provider-credential",
		mutationJournal: journal(),
		mutationScope: {
			persistence: "durable-cas",
			async run(_scope, action) {
				try {
					return await action();
				} catch (error) {
					if (error instanceof ResourceMutationNotSentError)
						throw error.refusal;
					throw error;
				}
			},
		},
	}).get(VERCEL_BLOB_PRODUCT_ID);
	if (!resolver) throw new Error("missing Blob resolver");
	return resolver;
}
function pinned(
	id = "store_1",
	environments = ["production"],
	extra: Record<string, string | boolean> = {},
) {
	return request(environments, {
		ref: {
			slot: "bucket",
			productId: VERCEL_BLOB_PRODUCT_ID,
			logicalId: "ci-cache",
			physicalId: id,
		},
		desired: extra,
	});
}
const retireWhenEmpty = () =>
	pinned("store_1", ["production"], { deleteWhenEmpty: true });
function rewriting(
	world: PactWorld,
	selects: (method: string, pathname: string) => boolean,
	rewrite: (body: JsonObject) => JsonObject,
): HttpTransport {
	return async (call) => {
		const response = await world.transport(call);
		if (!selects(call.method, new URL(call.url).pathname)) return response;
		return {
			...response,
			body: JSON.stringify(rewrite(parseJsonObject(response.body))),
		};
	};
}
function withStore(rewrite: (store: JsonObject) => JsonObject) {
	return (body: JsonObject): JsonObject => {
		if (!isJsonObject(body.store)) throw new Error("store read has no store");
		return { ...body, store: rewrite(body.store) };
	};
}
function owned(ownership: JsonObject) {
	return withStore(({ ownerId: _ownerId, ...store }) => ({
		...store,
		...ownership,
	}));
}
const storeRead = (method: string, pathname: string) =>
	method === "GET" && pathname === "/v1/storage/stores/store_1";
const mutated = (world: PactWorld, methods = ["POST", "PATCH", "DELETE"]) =>
	world.calls.some((call) => methods.includes(call.method));
const deletes = (world: PactWorld) =>
	world.calls
		.filter((call) => call.method === "DELETE")
		.map((call) => call.path);

const worlds: PactWorld[] = [];
function world(blobLifecycle?: PactLifecycle) {
	const created = pactBackedTransport(
		BLOB_PACT,
		blobLifecycle ? { lifecycle: blobLifecycle } : {},
	);
	worlds.push(created);
	return created;
}
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

describe("Vercel Blob lifecycle against its hand-authored pact", () => {
	it("creates once, connects through OIDC, then leaves the recorded store as it is", async () => {
		const w = world(lifecycle("absent", { [CONNECT]: "connected" }));
		const resolver = blobResolver();
		const first = await resolver.reconcile(request(), w.transport);
		expect(first).toMatchObject({
			action: "create",
			physicalId: "store_1",
			outputs: {
				name: "hobo-ci-cache",
				oidc: true,
				environments: ["production"],
			},
		});
		const second = await resolver.reconcile(
			pinned(first.physicalId),
			w.transport,
		);
		expect(second.action).toBe("noop");
		expect(w.countCreates()).toBe(1);
	});

	it("widens the connection to another environment", async () => {
		const w = world(
			lifecycle("connected", { [`PATCH ${CONNECTION}`]: "expanded" }),
		);
		const expanded = await blobResolver().reconcile(
			pinned("store_1", ["preview"]),
			w.transport,
		);
		expect(expanded.action).toBe("update");
		expect(expanded.outputs.environments).toEqual(["preview", "production"]);
		expect(w.countCreates()).toBe(0);
	});

	it("narrows a shared connection, then disconnects and deletes the empty store", async () => {
		const w = world(
			lifecycle("expanded", {
				[`PATCH ${CONNECTION}`]: "connected",
				[`DELETE ${CONNECTION}`]: "empty",
				[`DELETE ${STORE_PATH}`]: "absent",
			}),
		);
		const resolver = blobResolver();
		await resolver.delete(
			pinned("store_1", ["preview"], { deleteWhenEmpty: true }),
			w.transport,
		);
		expect(w.calls.some((call) => call.method === "DELETE")).toBe(false);
		await resolver.delete(retireWhenEmpty(), w.transport);
		await resolver.delete(retireWhenEmpty(), w.transport);
		expect(deletes(w)).toEqual([CONNECTION, STORE_PATH]);
	});

	it("reports a request the pact does not record as a fidelity violation", async () => {
		const control = pactBackedTransport(BLOB_PACT);
		await control.transport({
			method: "POST",
			url: `https://api.vercel.com${CONNECT.slice("POST ".length)}`,
			headers: {
				authorization: "Bearer test-provider-credential",
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				projectId,
				envVarEnvironments: ["production"],
				skipReadWriteToken: true,
			}),
			timeoutMs: 1000,
			maxResponseBytes: 4096,
		});
		await control.transport({
			method: "PATCH",
			url: `https://api.vercel.com${CONNECTION}`,
			headers: {
				authorization: "Bearer test-provider-credential",
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				envVarEnvironments: ["development"],
				skipReadWriteToken: true,
			}),
			timeoutMs: 1000,
			maxResponseBytes: 4096,
		});
		expect(control.fidelityViolations().map((v) => v.kind)).toEqual([
			"header-mismatch",
			"body-mismatch",
		]);
	});
});

describe("Vercel Blob provider lifecycle", () => {
	it("resolves the approved project name and pins its identity before connecting or retiring Blob", async () => {
		const w = world(
			lifecycle("absent", {
				[CONNECT]: "connected",
				[`DELETE ${CONNECTION}`]: "empty",
			}),
		);
		const resolver = blobResolver();
		const named: ResolveRequest = {
			...request(),
			desired: {
				store: "hobo-ci-cache",
				region: "iad1",
				access: "private",
				projectName: "hobo-ci",
				teamId: team,
				environments: ["production"],
				operationId: "operation-1",
			},
		};
		const created = await resolver.reconcile(named, w.transport);
		expect(created).toMatchObject({
			action: "create",
			outputs: { projectId, oidc: true, ready: true },
		});
		const pinnedName = {
			...named,
			ref: { ...named.ref, physicalId: created.physicalId },
		};
		await expect(resolver.delete(pinnedName, w.transport)).rejects.toThrow(
			/pinned project observation/u,
		);
		const recorded = {
			...pinnedName,
			observed: { id: created.physicalId, projectId },
		};
		expect((await resolver.reconcile(recorded, w.transport)).action).toBe(
			"noop",
		);
		await resolver.delete(recorded, w.transport);
		expect(deletes(w)).toEqual([CONNECTION]);
		expect(w.state()).toBe("empty");
	});
	it("refuses a different project or team before any Blob mutation", async () => {
		const w = world();
		const resolver = blobResolver();
		const named: ResolveRequest = {
			...request(),
			desired: {
				store: "hobo-ci-cache",
				region: "iad1",
				access: "private",
				projectName: "hobo-ci",
				teamId: "team_foreign",
				environments: ["production"],
				operationId: "operation-1",
			},
		};
		await expect(resolver.reconcile(named, w.transport)).rejects.toThrow(
			/team/u,
		);
		expect(w.calls).toHaveLength(0);
		const wrongProject = rewriting(
			w,
			(method, pathname) =>
				method === "GET" && pathname === "/v9/projects/hobo-ci",
			(project) => ({ ...project, name: "different" }),
		);
		await expect(
			resolver.reconcile(
				{ ...named, desired: { ...named.desired, teamId: team } },
				wrongProject,
			),
		).rejects.toThrow(/project identity/u);
		expect(w.calls.some((call) => call.method !== "GET")).toBe(false);
	});
	it("preserves retained objects and other projects", async () => {
		const occupied = world(lifecycle("occupied"));
		const resolver = blobResolver();
		await expect(
			resolver.delete(retireWhenEmpty(), occupied.transport),
		).rejects.toThrow(/verified empty/u);
		expect(mutated(occupied, ["DELETE", "PATCH"])).toBe(false);
		const shared = world(
			lifecycle("shared", { [`DELETE ${CONNECTION}`]: "others" }),
		);
		await resolver.delete(retireWhenEmpty(), shared.transport);
		expect(deletes(shared)).toEqual([CONNECTION]);
		expect(shared.state()).toBe("others");
	});
	it("can create a new incarnation after a verified teardown", async () => {
		const w = world(
			lifecycle("absent", {
				[CONNECT]: "connected",
				[`DELETE ${CONNECTION}`]: "empty",
				[`DELETE ${STORE_PATH}`]: "absent",
			}),
		);
		const resolver = blobResolver();
		const first = await resolver.reconcile(request(), w.transport);
		await resolver.delete(
			pinned(first.physicalId, ["production"], { deleteWhenEmpty: true }),
			w.transport,
		);
		expect(w.state()).toBe("absent");
		const again = await resolver.reconcile(
			request(["production"], { desired: { operationId: "operation-2" } }),
			w.transport,
		);
		expect(again.action).toBe("create");
		expect(w.state()).toBe("connected");
		expect(w.countCreates()).toBe(2);
		expect(deletes(w)).toEqual([CONNECTION, STORE_PATH]);
	});
	it("does not duplicate a store when the create response is lost", async () => {
		const w = world(lifecycle("absent"));
		const resolver = blobResolver();
		let lost = false;
		const unreliable: HttpTransport = async (call) => {
			const response = await w.transport(call);
			if (
				!lost &&
				call.method === "POST" &&
				new URL(call.url).pathname === "/v1/storage/stores/blob"
			) {
				lost = true;
				throw new Error("response lost after provider committed");
			}
			return response;
		};
		await expect(resolver.reconcile(request(), unreliable)).rejects.toThrow();
		await expect(
			resolver.reconcile(request(), unreliable),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(w.state()).toBe("created");
		expect(w.countCreates()).toBe(1);
		expect(w.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("rejects ambiguous or unrelated stores rather than creating or adopting them", async () => {
		const resolver = blobResolver();
		const ambiguous = world(lifecycle("ambiguous"));
		await expect(
			resolver.reconcile(request(), ambiguous.transport),
		).rejects.toThrow(/multiple Vercel stores/u);
		const unrelated = world(lifecycle("created"));
		await expect(
			resolver.reconcile(request(), unrelated.transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		const integration = world(lifecycle("integration"));
		await expect(
			resolver.reconcile(request(), integration.transport),
		).rejects.toThrow(/store type/u);
		for (const w of [ambiguous, unrelated, integration])
			expect(mutated(w, ["POST"])).toBe(false);
	});
	it("requires a team, durable coordination, valid settings, and a recorded ID before mutation", async () => {
		const w = world();
		const withoutScope = vercelResolverRegistry({
			teamId: team,
			resolveCredential: async () => "value",
			mutationJournal: journal(),
		}).get(VERCEL_BLOB_PRODUCT_ID);
		if (!withoutScope) throw new Error("missing Blob resolver");
		await expect(
			withoutScope.reconcile(request(), w.transport),
		).rejects.toThrow(/durable mutation journal and shared mutation scope/u);
		const resolver = blobResolver();
		await expect(resolver.delete(request(), w.transport)).rejects.toThrow(
			/recorded physical store ID/u,
		);
		await expect(
			resolver.reconcile(request(["staging"]), w.transport),
		).rejects.toThrow(/requires a valid/u);
		expect(w.calls).toHaveLength(0);
	});
	it("does not replace an immutable store or silently use a static token", async () => {
		const resolver = blobResolver();
		const relocated = world(lifecycle("relocated"));
		await expect(
			resolver.reconcile(pinned(), relocated.transport),
		).rejects.toThrow(/differs from the desired/u);
		const tokened = world(lifecycle("tokened"));
		await expect(
			resolver.reconcile(pinned(), tokened.transport),
		).rejects.toThrow(/not OIDC-only/u);
		for (const w of [relocated, tokened])
			expect(mutated(w, ["POST", "DELETE"])).toBe(false);
	});
	it("refuses incomplete provider inventory before deleting or connecting", async () => {
		const w = world(lifecycle("connected"));
		const resolver = blobResolver();
		const incomplete = rewriting(
			w,
			storeRead,
			withStore(({ projectsMetadata: _projectsMetadata, ...store }) => store),
		);
		await expect(
			resolver.delete(retireWhenEmpty(), incomplete),
		).rejects.toThrow(/connection inventory is missing/u);
		await expect(resolver.reconcile(pinned(), incomplete)).rejects.toThrow(
			/connection inventory is missing/u,
		);
		expect(mutated(w)).toBe(false);
	});
	it.each([
		["missing", {}],
		["foreign", { ownerId: "team_other" }],
		["malformed", { ownerId: null }],
		["conflicting", { ownerId: team, accountId: "team_other" }],
	])(
		"rejects %s Blob owner evidence before reads or mutations",
		async (_name, ownership) => {
			const w = world(lifecycle("connected"));
			const resolver = blobResolver();
			const observed = rewriting(w, storeRead, owned(ownership));
			await expect(resolver.read(pinned(), observed)).rejects.toThrow(/owner/u);
			await expect(resolver.reconcile(request(), observed)).rejects.toThrow(
				/owner/u,
			);
			await expect(
				resolver.delete(retireWhenEmpty(), observed),
			).rejects.toThrow(/owner/u);
			expect(w.calls.some((call) => call.method !== "GET")).toBe(false);
		},
	);
	it.each([
		{ ownerId: team },
		{ accountId: team },
		{ teamId: team },
		{ ownerId: team, accountId: team, teamId: team },
	])(
		"accepts only matching, explicit Blob owner identities %#",
		async (ownership) => {
			const w = world(lifecycle("connected"));
			const observed = rewriting(w, storeRead, owned(ownership));
			await expect(
				blobResolver().read(pinned(), observed),
			).resolves.toMatchObject({
				physicalId: "store_1",
			});
		},
	);
	it("rejects a foreign account and incomplete store listing without mutation", async () => {
		const resolver = blobResolver();
		const foreign = world(lifecycle("foreign"));
		await expect(
			resolver.reconcile(request(), foreign.transport),
		).rejects.toThrow(/owner/u);
		const paginated = world(lifecycle("absent"));
		const partial = rewriting(
			paginated,
			(method, pathname) =>
				method === "GET" && pathname === "/v1/storage/stores",
			(body) => ({ ...body, hasMore: true }),
		);
		await expect(resolver.reconcile(request(), partial)).rejects.toThrow(
			/inventory is missing or incomplete/u,
		);
		for (const w of [foreign, paginated])
			expect(mutated(w, ["POST"])).toBe(false);
	});
	it("observes absence and retires a leftover store after its project is deleted", async () => {
		const resolver = blobResolver();
		const disconnecting = world(
			lifecycle("connected", { [`DELETE ${CONNECTION}`]: "empty" }),
		);
		await resolver.delete(pinned(), disconnecting.transport);
		expect(deletes(disconnecting)).toEqual([CONNECTION]);
		const retired = world(lifecycle("retired"));
		expect(await resolver.read?.(pinned(), retired.transport)).toBe(undefined);
		expect(await resolver.observeAbsence?.(pinned(), retired.transport)).toBe(
			true,
		);

		const leftover = world(
			lifecycle("orphaned", { [`DELETE ${STORE_PATH}`]: "retired" }),
		);
		await expect(resolver.read?.(pinned(), leftover.transport)).rejects.toThrow(
			/outlived its pinned Vercel project/u,
		);
		await resolver.delete(retireWhenEmpty(), leftover.transport);
		expect(deletes(leftover)).toEqual([STORE_PATH]);
		expect(leftover.state()).toBe("retired");
	});
	it("does not delete a deleted project's store that holds data or other connections", async () => {
		for (const state of ["orphanedWithData", "orphanedShared"] as const) {
			const w = world(lifecycle(state));
			await expect(
				blobResolver().delete(retireWhenEmpty(), w.transport),
			).rejects.toThrow(/verified empty|other project connections/u);
			expect(w.calls.every((call) => call.method === "GET")).toBe(true);
			expect(w.state()).toBe(state);
		}
	});
	it("keeps authoritative absence observation available when telemetry is enabled", async () => {
		const w = world(lifecycle("absent"));
		const points: string[] = [];
		const resolver = vercelResolverRegistry({
			teamId: team,
			resolveCredential: async () => "test-provider-credential",
			nowMs: () => 1000,
			metrics: {
				async metrics(batch) {
					points.push(
						...batch.map(
							(point) => point.attributes["hobo.resolver.operation"],
						),
					);
				},
			},
		}).get(VERCEL_BLOB_PRODUCT_ID);
		if (!resolver?.observeAbsence) throw new Error("absence observer was lost");
		expect(await resolver.observeAbsence(pinned(), w.transport)).toBe(true);
		expect(points).toContain("observeAbsence");
	});
});
