import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
	HttpTransport,
	ResolveRequest,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import {
	parseResolveRequest,
	ResolverError,
	type ResourceMutationJournal,
	stableDigest,
} from "@hobo/core";
import { isJsonObject, type JsonObject, type JsonValue } from "@hobo/core/json";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID,
	CLOUDFLARE_D1_PRODUCT_ID,
	CLOUDFLARE_KV_PRODUCT_ID,
	CLOUDFLARE_PAGES_PRODUCT_ID,
	CLOUDFLARE_QUEUES_PRODUCT_ID,
	CLOUDFLARE_R2_PRODUCT_ID,
	CLOUDFLARE_RESOLVED_PRODUCT_IDS,
	CLOUDFLARE_WORKERS_PRODUCT_ID,
	cloudflareResolverRegistry,
	cloudflareResolvers,
	createCloudflareWorkerVersionAdapter,
	guardedCloudflareTransport,
	redactCloudflareText,
	type WorkerVersionRef,
} from "../src/index.js";

const ACCOUNT_ID = "acct-1234";
const CREDENTIAL_REF = "owner://CLOUDFLARE_API_TOKEN";
const TOKEN = "cf-token-value";
const REVOKED_TOKEN = "cf-token-revoked";

/** A 40-character token-shaped string, as Cloudflare echoes them in errors. */
const LEAKED_TOKEN = "abcdefghij0123456789ABCDEFGHIJ0123456789";

function loadPact(file: string): PactDocument {
	const path = fileURLToPath(new URL(`../contracts/${file}`, import.meta.url));
	return parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path);
}

const RESOLVERS_PACT = loadPact("provider-cloudflare-resolvers.pact.json");
const VERSIONS_PACT = loadPact("provider-cloudflare-worker-versions.pact.json");

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function pactWorld(
	lifecycle?: PactLifecycle,
	pact: PactDocument = RESOLVERS_PACT,
): PactWorld {
	const world = pactBackedTransport(pact, lifecycle ? { lifecycle } : {});
	worlds.push(world);
	return world;
}

function count(world: PactWorld, method: string, path: string): number {
	return world.calls.filter(
		(call) => call.method === method && call.path === path,
	).length;
}

function scenario(answers: Readonly<Record<string, string>>): PactLifecycle {
	return {
		initial: "scenario",
		created: "scenario",
		creates: [],
		answers: { scenario: answers },
		transitions: {},
	};
}

function variant(
	base: PactLifecycle,
	patch: {
		readonly initial?: string;
		readonly answers?: Readonly<
			Record<string, Readonly<Record<string, string>>>
		>;
		readonly transitions?: Readonly<Record<string, string>>;
	},
): PactLifecycle {
	const answers = { ...base.answers };
	for (const [state, overrides] of Object.entries(patch.answers ?? {}))
		answers[state] = { ...answers[state], ...overrides };
	return {
		...base,
		initial: patch.initial ?? base.initial,
		answers,
		transitions: { ...base.transitions, ...patch.transitions },
	};
}

interface RecordedCall {
	readonly method: string;
	readonly path: string;
	readonly search: string;
	readonly body: string | undefined;
}

interface UndocumentedReplies {
	readonly transport: HttpTransport;
	readonly calls: RecordedCall[];
}

function undocumentedReplies(
	handler: (call: RecordedCall) => TransportResponse,
): UndocumentedReplies {
	const calls: RecordedCall[] = [];
	return {
		calls,
		transport: async (request: TransportRequest) => {
			const url = new URL(request.url);
			const call = {
				method: request.method,
				path: url.pathname,
				search: url.search,
				body: request.body,
			};
			calls.push(call);
			return handler(call);
		},
	};
}

function json(status: number, payload: JsonValue): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	};
}

function ok(result: JsonValue): TransportResponse {
	return json(200, { success: true, errors: [], messages: [], result });
}

function replacing(
	world: PactWorld,
	replace: (request: TransportRequest) => TransportResponse | undefined,
): HttpTransport {
	return async (request) => replace(request) ?? world.transport(request);
}

function resolveCredential(): Promise<string> {
	return Promise.resolve(TOKEN);
}

function resolvers(options?: {
	readonly resolveCredential?: (ref: string) => Promise<string>;
}) {
	return cloudflareResolverRegistry({
		accountId: ACCOUNT_ID,
		resolveCredential: options?.resolveCredential ?? resolveCredential,
	});
}

function resolverFor(productId: string) {
	const resolver = resolvers().get(productId);
	if (resolver === undefined) {
		throw new Error(`no resolver registered for ${productId}`);
	}
	return resolver;
}

const SLOTS = {
	[CLOUDFLARE_R2_PRODUCT_ID]: "bucket",
	[CLOUDFLARE_D1_PRODUCT_ID]: "data",
	[CLOUDFLARE_KV_PRODUCT_ID]: "kv",
	[CLOUDFLARE_QUEUES_PRODUCT_ID]: "queue",
	[CLOUDFLARE_WORKERS_PRODUCT_ID]: "service",
	[CLOUDFLARE_PAGES_PRODUCT_ID]: "web",
	[CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID]: "schedule",
} as const satisfies Record<string, ResolveRequest["ref"]["slot"]>;

function fixtureOwner() {
	const { owner } = parseResolveRequest({
		ref: {
			slot: "bucket",
			productId: CLOUDFLARE_R2_PRODUCT_ID,
			logicalId: "app-primary",
		},
		desired: {},
		credentialRef: CREDENTIAL_REF,
		owner: `sha256:${"a1".repeat(32)}`,
	});
	if (owner === undefined) throw new Error("the fixture owner did not parse");
	return owner;
}

const OWNER = fixtureOwner();

function request(
	productId: string,
	overrides?: {
		readonly logicalId?: string;
		readonly physicalId?: string;
		readonly desired?: Readonly<JsonObject>;
		readonly credentialRef?: string;
	},
): ResolveRequest {
	const slot = SLOTS[productId];
	if (slot === undefined) throw new Error(`no slot for ${productId}`);
	const physicalId = overrides?.physicalId;
	return {
		ref: {
			slot,
			productId,
			logicalId: overrides?.logicalId ?? "app-primary",
			...(physicalId !== undefined ? { physicalId } : undefined),
		},
		desired: overrides?.desired ?? {},
		credentialRef: overrides?.credentialRef ?? CREDENTIAL_REF,
		owner: OWNER,
	};
}

/** The code a refusal carried, or undefined if the call resolved. */
async function refusalCode(
	call: () => Promise<void>,
): Promise<string | undefined> {
	try {
		await call();
		return undefined;
	} catch (error) {
		if (error instanceof ResolverError) return error.code;
		throw error;
	}
}

async function refusalMessage(call: () => Promise<void>): Promise<string> {
	try {
		await call();
		return "";
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
}

const R2_COLLECTION = `/client/v4/accounts/${ACCOUNT_ID}/r2/buckets`;
const D1_COLLECTION = `/client/v4/accounts/${ACCOUNT_ID}/d1/database`;
const KV_COLLECTION = `/client/v4/accounts/${ACCOUNT_ID}/storage/kv/namespaces`;
const QUEUES_COLLECTION = `/client/v4/accounts/${ACCOUNT_ID}/queues`;
const PAGES_COLLECTION = `/client/v4/accounts/${ACCOUNT_ID}/pages/projects`;
const WORKER_SCRIPT = `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/app-primary`;
const ACCOUNT_SUBDOMAIN = `/client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`;

const R2_BUCKET = `GET ${R2_COLLECTION}/app-primary`;
const R2_CREATE = `POST ${R2_COLLECTION}`;
const R2_DELETE = `DELETE ${R2_COLLECTION}/app-primary`;
const R2_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [R2_CREATE],
	answers: {
		absent: {
			[R2_BUCKET]: "r2: get a bucket before it exists",
			[R2_DELETE]: "r2: delete a bucket that does not exist",
		},
		present: {
			[R2_BUCKET]: "r2: get a bucket",
			[R2_DELETE]: "r2: delete a bucket",
		},
	},
	transitions: { [R2_CREATE]: "present", [R2_DELETE]: "absent" },
};

const D1_LOOKUP = `GET ${D1_COLLECTION}?name=app-primary`;
const D1_CREATE = `POST ${D1_COLLECTION}`;
const D1_PATCH = `PATCH ${D1_COLLECTION}/uuid-app-primary`;
const D1_DELETE = `DELETE ${D1_COLLECTION}/uuid-app-primary`;
const D1_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [D1_CREATE],
	answers: {
		absent: { [D1_LOOKUP]: "d1: find a database before it exists" },
		present: { [D1_LOOKUP]: "d1: find a database without read replication" },
		replicated: {
			[D1_LOOKUP]: "d1: find a database with automatic read replication",
		},
	},
	transitions: {
		[D1_CREATE]: "present",
		[D1_PATCH]: "replicated",
		[D1_DELETE]: "absent",
	},
};

const KV_LIST = `GET ${KV_COLLECTION}?page=1&per_page=100`;
const KV_CREATE = `POST ${KV_COLLECTION}`;
const KV_DELETE = `DELETE ${KV_COLLECTION}/ns-app-primary`;
const KV_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [KV_CREATE],
	answers: {
		absent: { [KV_LIST]: "kv: list namespaces before one exists" },
		present: { [KV_LIST]: "kv: list namespaces" },
	},
	transitions: { [KV_CREATE]: "present", [KV_DELETE]: "absent" },
};

const QUEUES_LIST = `GET ${QUEUES_COLLECTION}?page=1&per_page=100`;
const QUEUES_CREATE = `POST ${QUEUES_COLLECTION}`;
const QUEUES_UPDATE = `PUT ${QUEUES_COLLECTION}/q-app-primary`;
const QUEUES_DELETE = `DELETE ${QUEUES_COLLECTION}/q-app-primary`;
const QUEUES_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [QUEUES_CREATE],
	answers: {
		absent: { [QUEUES_LIST]: "queues: list queues before one exists" },
		present: { [QUEUES_LIST]: "queues: list queues" },
		delayed: { [QUEUES_LIST]: "queues: list queues after a delivery delay" },
	},
	transitions: {
		[QUEUES_CREATE]: "present",
		[QUEUES_UPDATE]: "delayed",
		[QUEUES_DELETE]: "absent",
	},
};

const PAGES_PROJECT = `GET ${PAGES_COLLECTION}/app-primary`;
const PAGES_CREATE = `POST ${PAGES_COLLECTION}`;
const PAGES_PATCH = `PATCH ${PAGES_COLLECTION}/app-primary`;
const PAGES_DELETE = `DELETE ${PAGES_COLLECTION}/app-primary`;
const PAGES_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [PAGES_CREATE],
	answers: {
		absent: {
			[PAGES_PROJECT]: "pages: get a project before it exists",
			[PAGES_DELETE]: "pages: delete a project that does not exist",
		},
		present: {
			[PAGES_PROJECT]: "pages: get a project",
			[PAGES_DELETE]: "pages: delete a project",
		},
		release: {
			[PAGES_PROJECT]: "pages: get a project releasing from release",
			[PAGES_DELETE]: "pages: delete a project",
		},
	},
	transitions: {
		[PAGES_CREATE]: "present",
		[PAGES_PATCH]: "release",
		[PAGES_DELETE]: "absent",
	},
};

const WORKER_SETTINGS = `GET ${WORKER_SCRIPT}/settings`;
const WORKER_UPLOAD = `PUT ${WORKER_SCRIPT}`;
const WORKER_CONTENT = `GET ${WORKER_SCRIPT}`;
const WORKER_SUBDOMAIN = `GET ${WORKER_SCRIPT}/subdomain`;
const WORKER_EXPOSE = `POST ${WORKER_SCRIPT}/subdomain`;
const WORKER_DELETE = `DELETE ${WORKER_SCRIPT}`;
const deployedWorker = {
	[WORKER_SETTINGS]: "workers: get settings",
	[WORKER_CONTENT]: "workers: download module content",
	[WORKER_DELETE]: "workers: delete a script",
};
const WORKERS_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [WORKER_UPLOAD],
	identity: "client-supplied",
	answers: {
		absent: {
			[WORKER_SETTINGS]: "workers: get settings before the script exists",
			[WORKER_CONTENT]: "workers: download content before the script exists",
			[WORKER_DELETE]: "workers: delete a script that does not exist",
		},
		present: {
			...deployedWorker,
			[WORKER_SUBDOMAIN]: "workers: get the script subdomain while private",
		},
		public: {
			...deployedWorker,
			[WORKER_SUBDOMAIN]: "workers: get the script subdomain while public",
		},
	},
	transitions: {
		[WORKER_UPLOAD]: "present",
		[WORKER_EXPOSE]: "public",
		[WORKER_DELETE]: "absent",
	},
};

const WORKER_SOURCE = "export default { fetch: () => new Response('hi') };";

const HARNESSES = [
	{
		name: "r2",
		productId: CLOUDFLARE_R2_PRODUCT_ID,
		lifecycle: R2_LIFECYCLE,
		desired: {},
		createMethod: "POST",
		createPath: R2_COLLECTION,
		physicalId: `${ACCOUNT_ID}/app-primary`,
	},
	{
		name: "d1",
		productId: CLOUDFLARE_D1_PRODUCT_ID,
		lifecycle: D1_LIFECYCLE,
		desired: {},
		createMethod: "POST",
		createPath: D1_COLLECTION,
		physicalId: "uuid-app-primary",
	},
	{
		name: "kv",
		productId: CLOUDFLARE_KV_PRODUCT_ID,
		lifecycle: KV_LIFECYCLE,
		desired: {},
		createMethod: "POST",
		createPath: KV_COLLECTION,
		physicalId: "ns-app-primary",
	},
	{
		name: "queues",
		productId: CLOUDFLARE_QUEUES_PRODUCT_ID,
		lifecycle: QUEUES_LIFECYCLE,
		desired: {},
		createMethod: "POST",
		createPath: QUEUES_COLLECTION,
		physicalId: "q-app-primary",
	},
	{
		name: "pages",
		productId: CLOUDFLARE_PAGES_PRODUCT_ID,
		lifecycle: PAGES_LIFECYCLE,
		desired: {},
		createMethod: "POST",
		createPath: PAGES_COLLECTION,
		physicalId: `${ACCOUNT_ID}/app-primary`,
	},
	{
		name: "workers",
		productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
		lifecycle: WORKERS_LIFECYCLE,
		desired: { script: WORKER_SOURCE } as Readonly<JsonObject>,
		createMethod: "PUT",
		createPath: WORKER_SCRIPT,
		physicalId: `${ACCOUNT_ID}/app-primary`,
	},
] as const;

describe("cloudflare resolver registry", () => {
	it("registers exactly the products the slot factories emit", () => {
		expect(
			resolvers()
				.list()
				.map((resolver) => resolver.productId),
		).toEqual([...CLOUDFLARE_RESOLVED_PRODUCT_IDS]);
	});

	it("reports cloudflare as the provider for every resolver", () => {
		for (const resolver of resolvers().list()) {
			expect(resolver.providerId).toBe("cloudflare");
		}
	});

	it("returns undefined for a product it does not resolve", () => {
		expect(resolvers().get("aws.s3/v1")).toBeUndefined();
	});

	it("refuses a resolver handed another product's request", async () => {
		const world = pactWorld();
		const resolver = resolverFor(CLOUDFLARE_R2_PRODUCT_ID);
		const foreign = request(CLOUDFLARE_D1_PRODUCT_ID);
		expect(
			await refusalCode(() => resolver.reconcile(foreign, world.transport)),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(world.calls).toHaveLength(0);
	});
});

describe.each(HARNESSES)(
	"$name resolver reconciles convergently against the hand-authored pact",
	({ productId, lifecycle, desired, createMethod, createPath, physicalId }) => {
		it("creates the resource when the provider does not have it", async () => {
			const world = pactWorld(lifecycle);
			const outcome = await resolverFor(productId).reconcile(
				request(productId, { desired }),
				world.transport,
			);
			expect(outcome.action).toBe("create");
			expect(outcome.physicalId).toBe(physicalId);
			expect(outcome.contract).toBe("hobo.resource-resolver/v1");
			expect(count(world, createMethod, createPath)).toBe(1);
		});

		it("reconciles twice into one resource with the same physical id", async () => {
			const world = pactWorld(lifecycle);
			const resolver = resolverFor(productId);
			const first = await resolver.reconcile(
				request(productId, { desired }),
				world.transport,
			);
			const second = await resolver.reconcile(
				request(productId, { desired, physicalId }),
				world.transport,
			);
			expect(second.physicalId).toBe(first.physicalId);
			expect(second.action).not.toBe("create");
			expect(count(world, createMethod, createPath)).toBe(1);
		});

		it("reads back nothing before the resource exists", async () => {
			const world = pactWorld(lifecycle);
			const resolver = resolverFor(productId);
			expect(resolver.read).toBeTypeOf("function");
			expect(
				await resolver.read?.(request(productId, { desired }), world.transport),
			).toBeUndefined();
		});

		it("reads back the resource once it exists", async () => {
			const world = pactWorld(lifecycle);
			const resolver = resolverFor(productId);
			await resolver.reconcile(
				request(productId, { desired }),
				world.transport,
			);
			const found = await resolver.read?.(
				request(productId, { desired, physicalId }),
				world.transport,
			);
			expect(found?.physicalId).toBe(physicalId);
		});

		it("noops a converged resource the request recorded", async () => {
			const world = pactWorld(lifecycle);
			const resolver = resolverFor(productId);
			await resolver.reconcile(
				request(productId, { desired }),
				world.transport,
			);
			const known = await resolver.reconcile(
				request(productId, { desired, physicalId }),
				world.transport,
			);
			expect(known.action).toBe("noop");
		});

		it("deletes the resource, and deleting a missing one succeeds", async () => {
			const world = pactWorld(lifecycle);
			const resolver = resolverFor(productId);
			await resolver.reconcile(
				request(productId, { desired }),
				world.transport,
			);
			await expect(
				resolver.delete(
					request(productId, { desired, physicalId }),
					world.transport,
				),
			).resolves.toBeUndefined();
			await expect(
				resolver.delete(
					request(productId, { desired, physicalId }),
					world.transport,
				),
			).resolves.toBeUndefined();
			expect(
				await resolver.read?.(request(productId, { desired }), world.transport),
			).toBeUndefined();
			expect(world.state()).toBe("absent");
		});

		it("deleting a resource that never existed succeeds", async () => {
			const world = pactWorld(lifecycle);
			await expect(
				resolverFor(productId).delete(
					request(productId, { desired }),
					world.transport,
				),
			).resolves.toBeUndefined();
		});
	},
);

describe("mutable deltas are applied, immutable drift is only reported", () => {
	it("d1 patches read replication when the observed mode differs", async () => {
		const world = pactWorld(D1_LIFECYCLE);
		const resolver = resolverFor(CLOUDFLARE_D1_PRODUCT_ID);
		await resolver.reconcile(
			request(CLOUDFLARE_D1_PRODUCT_ID),
			world.transport,
		);
		const updated = await resolver.reconcile(
			request(CLOUDFLARE_D1_PRODUCT_ID, {
				physicalId: "uuid-app-primary",
				desired: { readReplication: true },
			}),
			world.transport,
		);
		expect(updated.action).toBe("update");
		expect(updated.diagnostics).toContain("read replication set to auto");
		expect(count(world, "PATCH", `${D1_COLLECTION}/uuid-app-primary`)).toBe(1);
	});

	it("d1 creates with the requested read replication and does not patch it", async () => {
		const world = pactWorld(
			variant(D1_LIFECYCLE, { transitions: { [D1_CREATE]: "replicated" } }),
		);
		const resolver = resolverFor(CLOUDFLARE_D1_PRODUCT_ID);
		const desired = { readReplication: true };
		await resolver.reconcile(
			request(CLOUDFLARE_D1_PRODUCT_ID, { desired }),
			world.transport,
		);
		const second = await resolver.reconcile(
			request(CLOUDFLARE_D1_PRODUCT_ID, {
				desired,
				physicalId: "uuid-app-primary",
			}),
			world.transport,
		);
		expect(second.action).toBe("noop");
		expect(world.calls.map((call) => call.method)).toEqual([
			"GET",
			"POST",
			"GET",
		]);
	});

	it("pages patches the production branch when it drifts", async () => {
		const world = pactWorld(PAGES_LIFECYCLE);
		const resolver = resolverFor(CLOUDFLARE_PAGES_PRODUCT_ID);
		await resolver.reconcile(
			request(CLOUDFLARE_PAGES_PRODUCT_ID),
			world.transport,
		);
		const updated = await resolver.reconcile(
			request(CLOUDFLARE_PAGES_PRODUCT_ID, {
				physicalId: `${ACCOUNT_ID}/app-primary`,
				desired: { productionBranch: "release" },
			}),
			world.transport,
		);
		expect(updated.action).toBe("update");
		expect(updated.outputs.productionBranch).toBe("release");
	});

	it("queues updates queue-scoped settings and reports consumer-scoped ones", async () => {
		const world = pactWorld(QUEUES_LIFECYCLE);
		const resolver = resolverFor(CLOUDFLARE_QUEUES_PRODUCT_ID);
		await resolver.reconcile(
			request(CLOUDFLARE_QUEUES_PRODUCT_ID),
			world.transport,
		);
		const updated = await resolver.reconcile(
			request(CLOUDFLARE_QUEUES_PRODUCT_ID, {
				physicalId: "q-app-primary",
				desired: { deliveryDelaySeconds: 30, maxRetries: 3 },
			}),
			world.transport,
		);
		expect(updated.action).toBe("update");
		expect(count(world, "PUT", `${QUEUES_COLLECTION}/q-app-primary`)).toBe(1);
		expect(updated.diagnostics.join(" ")).toMatch(/maxRetries/u);
		expect(updated.diagnostics.join(" ")).toMatch(/consumer settings/u);
	});

	it("r2 reports a location drift rather than replacing the bucket", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		const resolver = resolverFor(CLOUDFLARE_R2_PRODUCT_ID);
		await resolver.reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID),
			world.transport,
		);
		const second = await resolver.reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID, {
				physicalId: `${ACCOUNT_ID}/app-primary`,
				desired: { locationHint: "eeur" },
			}),
			world.transport,
		);
		expect(second.action).not.toBe("replace");
		expect(second.diagnostics.join(" ")).toMatch(/immutable/u);
	});

	/**
	 * R2 accepts `locationHint` lowercase and reports `location` uppercase, so a
	 * case-sensitive compare would report drift on a bucket that is exactly
	 * where it was asked to be — a diagnostic firing on every reconcile teaches
	 * operators to ignore diagnostics.
	 */
	it("r2 does not report drift when the location differs only by case", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		const resolver = resolverFor(CLOUDFLARE_R2_PRODUCT_ID);
		const created = await resolver.reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID, { desired: { locationHint: "wnam" } }),
			world.transport,
		);
		const second = await resolver.reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID, {
				physicalId: `${ACCOUNT_ID}/app-primary`,
				desired: { locationHint: "WNAM" },
			}),
			world.transport,
		);
		expect(created.diagnostics.join(" ")).not.toMatch(/immutable/u);
		expect(second.diagnostics.join(" ")).not.toMatch(/immutable/u);
	});

	it("kv reports that ttlSeconds is a per-write setting", async () => {
		const world = pactWorld(KV_LIFECYCLE);
		const created = await resolverFor(CLOUDFLARE_KV_PRODUCT_ID).reconcile(
			request(CLOUDFLARE_KV_PRODUCT_ID, { desired: { ttlSeconds: 60 } }),
			world.transport,
		);
		expect(created.diagnostics.join(" ")).toMatch(/per write/u);
	});

	it("r2 sends the jurisdiction as a header on every call", async () => {
		const world = pactWorld(
			variant(R2_LIFECYCLE, {
				answers: {
					absent: { [R2_BUCKET]: "r2: get an EU bucket before it exists" },
				},
			}),
		);
		const created = await resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID, { desired: { jurisdiction: "eu" } }),
			world.transport,
		);
		expect(created.action).toBe("create");
		expect(world.calls).toHaveLength(2);
		for (const call of world.calls) {
			expect(call.headers?.["cf-r2-jurisdiction"]).toBe("eu");
		}
	});

	it("workers upload a multipart body carrying the module source", async () => {
		const world = pactWorld(WORKERS_LIFECYCLE);
		await resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
			request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				desired: { script: WORKER_SOURCE, compatibilityDate: "2026-01-01" },
			}),
			world.transport,
		);
		const upload = world.calls.find((call) => call.method === "PUT");
		expect(upload?.headers?.["content-type"]).toMatch(
			/^multipart\/form-data; /u,
		);
		expect(upload?.body).toContain(WORKER_SOURCE);
		expect(upload?.body).toContain('"compatibility_date":"2026-01-01"');
	});

	it("workers refuse to create a script with no source", async () => {
		const world = pactWorld(WORKERS_LIFECYCLE);
		expect(
			await refusalCode(() =>
				resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_WORKERS_PRODUCT_ID),
					world.transport,
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(count(world, "PUT", WORKER_SCRIPT)).toBe(0);
	});
});

describe("credentials are locators, and a missing one is a refusal", () => {
	it.each([
		["", "RESOLVER_CREDENTIAL_MISSING", "an empty ref names nothing"],
		["   ", "RESOLVER_CREDENTIAL_MISSING", "a blank ref names nothing"],
		[
			LEAKED_TOKEN,
			"RESOLVER_CREDENTIAL_NOT_A_REF",
			"a pasted token is material, not a locator",
		],
		[
			"CLOUDFLARE_API_TOKEN",
			"RESOLVER_CREDENTIAL_NOT_A_REF",
			"a bare name has no scheme",
		],
		["env:TOKEN", "RESOLVER_CREDENTIAL_NOT_A_REF", "a locator needs scheme://"],
	])("refuses credentialRef %j with %s", async (ref, code) => {
		const world = pactWorld(R2_LIFECYCLE);
		expect(
			await refusalCode(() =>
				resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_R2_PRODUCT_ID, { credentialRef: ref }),
					world.transport,
				),
			),
		).toBe(code);
		expect(world.calls).toHaveLength(0);
	});

	it("refuses when the host resolver returns nothing", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		const registry = resolvers({
			resolveCredential: async () => Promise.resolve(""),
		});
		expect(
			await refusalCode(() =>
				registry
					.get(CLOUDFLARE_R2_PRODUCT_ID)
					?.reconcile(request(CLOUDFLARE_R2_PRODUCT_ID), world.transport),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
		expect(world.calls).toHaveLength(0);
	});

	it("refuses when the host resolver throws, with remediation", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		const registry = resolvers({
			resolveCredential: () => Promise.reject(new Error("vault sealed")),
		});
		const resolver = registry.get(CLOUDFLARE_R2_PRODUCT_ID);
		expect(resolver).toBeDefined();
		const message = await refusalMessage(async () =>
			resolver?.reconcile(request(CLOUDFLARE_R2_PRODUCT_ID), world.transport),
		);
		expect(message).toMatch(/Register the reference/u);
		expect(message).toMatch(/vault sealed/u);
		expect(world.calls).toHaveLength(0);
	});

	it("sends the resolved material as a bearer token and never the ref", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		await resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID),
			world.transport,
		);
		expect(world.calls[0]?.headers?.authorization).toBe(`Bearer ${TOKEN}`);
		expect(JSON.stringify(world.calls)).not.toContain(CREDENTIAL_REF);
	});
});

describe("provider responses cross a parse boundary", () => {
	it("maps a non-success envelope to RESOLVER_PROVIDER_REJECTED", async () => {
		const world = pactWorld();
		const registry = resolvers({
			resolveCredential: () => Promise.resolve(REVOKED_TOKEN),
		});
		expect(
			await refusalCode(async () => {
				await registry
					.get(CLOUDFLARE_R2_PRODUCT_ID)
					?.reconcile(request(CLOUDFLARE_R2_PRODUCT_ID), world.transport);
			}),
		).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.calls.map((call) => call.method)).toEqual(["GET"]);
	});

	it("redacts token-shaped text out of the provider's error message", async () => {
		const fake = undocumentedReplies(() =>
			json(403, {
				success: false,
				errors: [{ code: 10000, message: `Invalid token ${LEAKED_TOKEN}` }],
				result: null,
			}),
		);
		const message = await refusalMessage(() =>
			resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
				request(CLOUDFLARE_R2_PRODUCT_ID),
				fake.transport,
			),
		);
		expect(message).not.toContain(LEAKED_TOKEN);
		expect(message).toContain("[redacted]");
		expect(message).toContain("Invalid token");
	});

	it("maps a non-JSON body to RESOLVER_OUTPUT_UNPARSEABLE", async () => {
		const fake = undocumentedReplies(() => ({
			status: 200,
			headers: {},
			body: "<html>maintenance</html>",
		}));
		expect(
			await refusalCode(() =>
				resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_R2_PRODUCT_ID),
					fake.transport,
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("maps a JSON body that is not the v4 envelope to RESOLVER_OUTPUT_UNPARSEABLE", async () => {
		const fake = undocumentedReplies(() =>
			json(200, { result: { name: "x" } }),
		);
		expect(
			await refusalCode(() =>
				resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_R2_PRODUCT_ID),
					fake.transport,
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("maps a successful envelope with an unusable result to RESOLVER_OUTPUT_UNPARSEABLE", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		expect(
			await refusalCode(() =>
				resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_R2_PRODUCT_ID),
					replacing(world, (call) =>
						call.method === "POST" ? ok("not-an-object") : undefined,
					),
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
		expect(world.calls.map((call) => call.method)).toEqual(["GET"]);
	});

	it("refuses a D1 record with no uuid rather than inventing an id", async () => {
		const world = pactWorld(D1_LIFECYCLE);
		expect(
			await refusalCode(() =>
				resolverFor(CLOUDFLARE_D1_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_D1_PRODUCT_ID),
					replacing(world, (call) =>
						call.method === "POST" ? ok({ name: "app-primary" }) : undefined,
					),
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
		expect(world.calls.map((call) => call.method)).toEqual(["GET"]);
	});

	it("redacts long token-shaped runs but leaves ordinary prose alone", () => {
		expect(redactCloudflareText(`bad token ${LEAKED_TOKEN}`)).toBe(
			"bad token [redacted]",
		);
		expect(redactCloudflareText("bucket name is invalid")).toBe(
			"bucket name is invalid",
		);
	});

	it("reports a request the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(RESOLVERS_PACT, {
			lifecycle: R2_LIFECYCLE,
		});
		await resolverFor(CLOUDFLARE_R2_PRODUCT_ID)
			.reconcile(
				request(CLOUDFLARE_R2_PRODUCT_ID, {
					logicalId: "unrecorded-bucket",
				}),
				world.transport,
			)
			.catch(() => undefined);
		expect(world.countUnmatched()).toBe(1);
		expect(world.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "unmatched-path", method: "GET" }),
			expect.objectContaining({ kind: "body-mismatch", method: "POST" }),
		]);
		const wrongBody = pactBackedTransport(RESOLVERS_PACT, {
			lifecycle: KV_LIFECYCLE,
		});
		await resolverFor(CLOUDFLARE_KV_PRODUCT_ID)
			.reconcile(
				request(CLOUDFLARE_KV_PRODUCT_ID, { desired: { name: "other-ns" } }),
				wrongBody.transport,
			)
			.catch(() => undefined);
		expect(wrongBody.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "body-mismatch", method: "POST" }),
		]);
	});
});

describe("paged lookups find a resource that is not on the first page", () => {
	it("keeps reading KV pages until the provider says it is done", async () => {
		const world = pactWorld(
			scenario({ [KV_LIST]: "kv: list namespaces page 1 of 2" }),
		);
		const found = await resolverFor(CLOUDFLARE_KV_PRODUCT_ID).read?.(
			request(CLOUDFLARE_KV_PRODUCT_ID, { physicalId: "ns-app-primary" }),
			world.transport,
		);
		expect(found?.physicalId).toBe("ns-app-primary");
		expect(world.calls.map((call) => call.path)).toEqual([
			`${KV_COLLECTION}?page=1&per_page=100`,
			`${KV_COLLECTION}?page=2&per_page=100`,
		]);
	});
});

describe("the Cloudflare guard is what makes an injected transport safe", () => {
	it("passes a legitimate Cloudflare v4 call through", async () => {
		const world = pactWorld(R2_LIFECYCLE);
		const guarded = guardedCloudflareTransport(world.transport);
		const outcome = await resolverFor(CLOUDFLARE_R2_PRODUCT_ID).reconcile(
			request(CLOUDFLARE_R2_PRODUCT_ID),
			guarded,
		);
		expect(outcome.action).toBe("create");
	});

	it.each([
		[
			"https://api.cloudfIare.com/client/v4/accounts/a/r2/buckets",
			"TRANSPORT_HOST_FORBIDDEN",
		],
		["https://api.cloudflare.com/admin/accounts", "TRANSPORT_PATH_FORBIDDEN"],
		[
			"http://api.cloudflare.com/client/v4/accounts/a/r2/buckets",
			"TRANSPORT_SCHEME_FORBIDDEN",
		],
	])("refuses %s with %s before it reaches the provider", async (url, code) => {
		const world = pactWorld();
		const guarded = guardedCloudflareTransport(world.transport);
		await expect(
			guarded({
				method: "GET",
				url,
				headers: {},
				timeoutMs: 1_000,
				maxResponseBytes: 1_024,
			}),
		).rejects.toMatchObject({ code });
		expect(world.calls).toHaveLength(0);
	});
});

describe("resolver construction fails closed", () => {
	it("refuses an empty accountId rather than targeting the wrong tenant", () => {
		expect(() =>
			cloudflareResolvers({ accountId: "  ", resolveCredential }),
		).toThrow(/accountId/u);
	});
});

describe("Workers native lifecycle and serving proof", () => {
	it("activates public workers.dev only when explicitly requested and reads actual source/endpoint", async () => {
		const world = pactWorld(WORKERS_LIFECYCLE),
			r = resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID),
			req = request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				desired: { script: WORKER_SOURCE, workersDev: true },
			});
		const created = await r.reconcile(req, world.transport);
		expect(created.outputs).toMatchObject({
			ready: true,
			operationConfirmed: true,
			workersDev: true,
			servingEndpoint: "https://app-primary.account-owned.workers.dev",
		});
		expect(created.outputs.artifactDigest).toBe(
			`sha256:${createHash("sha256").update(WORKER_SOURCE).digest("hex")}`,
		);
		expect(count(world, "POST", `${WORKER_SCRIPT}/subdomain`)).toBe(1);
		await r.reconcile(req, world.transport);
		expect(count(world, "PUT", WORKER_SCRIPT)).toBe(1);
		expect(count(world, "POST", `${WORKER_SCRIPT}/subdomain`)).toBe(1);
	});
	it("does not invent a public endpoint or activate a private generic Worker", async () => {
		const world = pactWorld(WORKERS_LIFECYCLE),
			result = await resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
				request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
					desired: { script: WORKER_SOURCE },
				}),
				world.transport,
			);
		expect(result.outputs.ready).toBe(true);
		expect(result.outputs.workersDev).toBe(false);
		expect(result.outputs.servingEndpoint).toBeUndefined();
		expect(world.calls.every((call) => call.method !== "POST")).toBe(true);
	});
	it("requires the provider to acknowledge public activation", async () => {
		const world = pactWorld(WORKERS_LIFECYCLE);
		await expect(
			resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
				request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
					desired: { script: WORKER_SOURCE, workersDev: true },
				}),
				replacing(world, (call) =>
					call.method === "POST" && call.url.endsWith("/subdomain")
						? ok({ enabled: false })
						: undefined,
				),
			),
		).rejects.toThrow(/confirm.*exposure/);
	});
	it("refuses a foreign or missing native account subdomain", async () => {
		for (const account of [{ subdomain: "foreign.example" }, {}]) {
			const world = pactWorld(WORKERS_LIFECYCLE);
			await expect(
				resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
						desired: { script: WORKER_SOURCE, workersDev: true },
					}),
					replacing(world, (call) =>
						new URL(call.url).pathname === ACCOUNT_SUBDOMAIN
							? ok(account)
							: undefined,
					),
				),
			).rejects.toThrow(/invalid native serving subdomain/);
		}
	});
	it("keeps settings-only observations pending without an artifact proof", async () => {
		const world = pactWorld(
			variant(WORKERS_LIFECYCLE, {
				answers: {
					present: {
						[WORKER_CONTENT]:
							"workers: download content before the script exists",
					},
				},
			}),
		);
		const result = await resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
			request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				desired: { script: WORKER_SOURCE },
			}),
			world.transport,
		);
		expect(result.outputs.ready).toBe(false);
		expect(result.outputs.operationConfirmed).toBe(false);
		expect(result.outputs.artifactDigest).toBeUndefined();
		expect(result.outputs.servingEndpoint).toBeUndefined();
	});
	it("reports actual differing source bytes instead of copying the desired digest", async () => {
		const world = pactWorld(
			variant(WORKERS_LIFECYCLE, {
				answers: {
					present: {
						[WORKER_CONTENT]:
							"workers: download content uploaded by another tool",
					},
				},
			}),
		);
		const r = resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID);
		const req = request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
			desired: { script: WORKER_SOURCE },
		});
		const result = await r.reconcile(req, world.transport);
		const normal = await r.reconcile(
			req,
			pactWorld(WORKERS_LIFECYCLE).transport,
		);
		expect(result.outputs.artifactDigest).not.toBe(
			normal.outputs.artifactDigest,
		);
	});
	it("deactivates a public Worker only when explicitly requested", async () => {
		const published = pactWorld(WORKERS_LIFECYCLE);
		const withdrawn = pactWorld(
			variant(WORKERS_LIFECYCLE, {
				initial: "public",
				transitions: { [WORKER_EXPOSE]: "present" },
			}),
		);
		const r = resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID);
		await r.reconcile(
			request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				desired: { script: WORKER_SOURCE, workersDev: true },
			}),
			published.transport,
		);
		const result = await r.reconcile(
			request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				desired: { script: WORKER_SOURCE, workersDev: false },
			}),
			withdrawn.transport,
		);
		expect(result.outputs.ready).toBe(true);
		expect(result.outputs.workersDev).toBe(false);
		expect(result.outputs.servingEndpoint).toBeUndefined();
		const subdomainPosts = [published, withdrawn].map((world) =>
			count(world, "POST", `${WORKER_SCRIPT}/subdomain`),
		);
		expect(subdomainPosts).toEqual([1, 1]);
		expect(count(published, "PUT", WORKER_SCRIPT)).toBe(1);
		expect(count(withdrawn, "PUT", WORKER_SCRIPT)).toBe(0);
	});
	it("never recreates a missing pinned Worker or follows a conflicting desired name", async () => {
		for (const req of [
			request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				physicalId: `${ACCOUNT_ID}/app-primary`,
				desired: { script: WORKER_SOURCE },
			}),
			request(CLOUDFLARE_WORKERS_PRODUCT_ID, {
				physicalId: `${ACCOUNT_ID}/owned`,
				desired: { name: "foreign", script: WORKER_SOURCE },
			}),
		]) {
			const world = pactWorld(WORKERS_LIFECYCLE);
			await expect(
				resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
					req,
					world.transport,
				),
			).rejects.toThrow(/pinned|recorded/);
			expect(world.calls.every((call) => call.method === "GET")).toBe(true);
		}
	});
	it("rejects unsupported exposure flags, module injection and oversized unobservable artifacts before I/O", async () => {
		for (const desired of [
			{ script: WORKER_SOURCE, workersDev: "true" },
			{ script: WORKER_SOURCE, mainModule: 'bad"\r\nmodule.js' },
			{ script: "x".repeat(524288) },
			{ script: WORKER_SOURCE, routes: ["invented"] },
		]) {
			const world = pactWorld(WORKERS_LIFECYCLE);
			await expect(
				resolverFor(CLOUDFLARE_WORKERS_PRODUCT_ID).reconcile(
					request(CLOUDFLARE_WORKERS_PRODUCT_ID, { desired }),
					world.transport,
				),
			).rejects.toThrow();
			expect(world.calls).toHaveLength(0);
		}
	});
});

describe("Cron Triggers resolver", () => {
	const SCHEDULES = `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/api/schedules`;
	const LIST = `GET ${SCHEDULES}`;
	const desired = { target: "api", cron: "*/15 * * * *" };

	it("refuses to replace a Worker's list when adding a trigger", async () => {
		const world = pactWorld(
			scenario({ [LIST]: "cron: list a nightly schedule" }),
		);
		const resolver = resolverFor(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID);
		await expect(
			resolver.reconcile(
				request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, {
					logicalId: "repair",
					desired,
				}),
				world.transport,
			),
		).rejects.toThrow(/concurrent changes/);
		expect(world.calls.length).toBeGreaterThan(0);
		expect(world.calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("observes an existing trigger but does not remove an unowned one", async () => {
		const world = pactWorld(
			scenario({ [LIST]: "cron: list a nightly and a quarter-hour schedule" }),
		);
		const resolver = resolverFor(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID);
		const existing = await resolver.reconcile(
			request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, {
				logicalId: "repair",
				physicalId: "api:*/15 * * * *",
				desired,
			}),
			world.transport,
		);
		expect(existing.action).toBe("noop");
		await expect(
			resolver.delete(
				request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, {
					logicalId: "repair",
					desired,
				}),
				world.transport,
			),
		).rejects.toThrow(/ownership verified/);
		expect(world.calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("refuses without a Worker, a cadence, or a deployed Worker", async () => {
		const resolver = resolverFor(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID);
		const world = pactWorld(
			scenario({
				[LIST]: "cron: list schedules of a Worker that is not deployed",
			}),
		);
		for (const partial of [{ cron: "*/15 * * * *" }, { target: "api" }])
			expect(
				await refusalCode(async () => {
					await resolver.reconcile(
						request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, { desired: partial }),
						world.transport,
					);
				}),
			).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(world.calls).toHaveLength(0);
		expect(
			await refusalCode(async () => {
				await resolver.reconcile(
					request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, { desired }),
					world.transport,
				);
			}),
		).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("refuses invalid Worker path segments and malformed schedule lists", async () => {
		const resolver = resolverFor(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID);
		const fake = undocumentedReplies(() =>
			ok({ schedules: [{ cron: desired.cron }, {}] }),
		);
		for (const target of ["..", ".", "../api", "api\\other"])
			await expect(
				resolver.read(
					request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, {
						desired: { ...desired, target },
					}),
					fake.transport,
				),
			).rejects.toThrow(/invalid Worker name/);
		expect(fake.calls).toHaveLength(0);
		await expect(
			resolver.read(
				request(CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID, { desired }),
				fake.transport,
			),
		).rejects.toThrow(/invalid schedule/);
		expect(fake.calls.every((call) => call.method === "GET")).toBe(true);
	});
});

function cloudflareId(n: number) {
	return `00000000-1111-2222-3333-${String(n).padStart(12, "0")}`;
}
const moduleText = "export default {fetch: () => new Response('published')};\n";
const bindingRows = [
	{ type: "kv_namespace", name: "DATA", namespace_id: "north" },
];
const workerExports = {
	Counter: { type: "durable-object", storage: "sqlite" },
};
const baseline: WorkerVersionRef = {
	accountId: "a".repeat(32),
	scriptName: "shop",
	versionId: cloudflareId(1),
	moduleDigest: `sha256:${"a".repeat(64)}`,
	bindingsDigest: stableDigest(bindingRows),
	etag: "old",
};
const selected: WorkerVersionRef = {
	...baseline,
	versionId: cloudflareId(2),
	moduleDigest: `sha256:${createHash("sha256").update(moduleText).digest("hex")}`,
	etag: "next",
};
const scriptPath = `/client/v4/accounts/${baseline.accountId}/workers/scripts/shop`;
const moduleUpload = {
	base: baseline,
	expectedDeploymentId: cloudflareId(30),
	operationId: "upload",
	moduleDigest: selected.moduleDigest,
	mainModule: "worker.js",
};
function step(
	candidatePercent: number,
	expectedDeploymentId = cloudflareId(30),
) {
	return {
		previous: baseline,
		candidate: selected,
		previousPercent: 100 - candidatePercent,
		candidatePercent,
		expectedDeploymentId,
		operationId: `step-${candidatePercent}`,
	};
}

const DEPLOYMENTS = `GET ${scriptPath}/deployments`;
const DEPLOY = `POST ${scriptPath}/deployments`;
const PREDECESSOR = `GET ${scriptPath}/versions/${baseline.versionId}`;
const CANDIDATE = `GET ${scriptPath}/versions/${selected.versionId}`;
const SETTINGS = `GET ${scriptPath}/settings`;
const SERVING_PREDECESSOR =
	"deployments: list the predecessor serving all traffic";
const listedAfter = (label: string) =>
	`deployments: list after the step to ${label}`;

interface DeploymentScenario {
	readonly before?: string;
	readonly after?: string;
	readonly predecessor?: string;
	readonly candidate?: string;
	readonly settings?: string;
	readonly afterFirstRead?: boolean;
}

function deployments(scenario: DeploymentScenario = {}): PactLifecycle {
	const versions = {
		[PREDECESSOR]: scenario.predecessor ?? "versions: get the predecessor",
		[CANDIDATE]: scenario.candidate ?? "versions: get the candidate",
		[SETTINGS]: scenario.settings ?? "settings: read the owner's tag",
	};
	return {
		initial: "before",
		created: "after",
		creates: [DEPLOY],
		answers: {
			before: {
				...versions,
				[DEPLOYMENTS]: scenario.before ?? SERVING_PREDECESSOR,
			},
			after: {
				...versions,
				[DEPLOYMENTS]: scenario.after ?? scenario.before ?? SERVING_PREDECESSOR,
			},
		},
		transitions: scenario.afterFirstRead
			? { [DEPLOYMENTS]: "after" }
			: { [DEPLOY]: "after" },
	};
}

function versionFixture(initial: DeploymentScenario = {}) {
	const state = { approved: true, lost: false };
	const used: PactWorld[] = [];
	let world = pactWorld(deployments(initial), VERSIONS_PACT);
	used.push(world);
	const use = (scenario: DeploymentScenario) => {
		world = pactWorld(deployments(scenario), VERSIONS_PACT);
		used.push(world);
	};
	const transport: HttpTransport = async (call) => {
		const response = await world.transport(call);
		if (
			state.lost &&
			call.method === "POST" &&
			new URL(call.url).pathname === `${scriptPath}/deployments`
		)
			throw new Error(LEAKED_TOKEN);
		return response;
	};
	const entries = new Map<string, string>();
	const acknowledged = new Set<string>();
	const journal: ResourceMutationJournal = {
		persistence: "durable-cas",
		async claim({ mutationId, requestDigest }) {
			if (entries.has(mutationId)) {
				if (entries.get(mutationId) !== requestDigest)
					throw new Error("digest mismatch");
				return {
					status: acknowledged.has(mutationId) ? "acknowledged" : "uncertain",
				};
			}
			entries.set(mutationId, requestDigest);
			return { status: "claimed" };
		},
		async acknowledge(mutationId) {
			acknowledged.add(mutationId);
		},
		async uncertain() {},
	};
	const connect = (
		credentialRef = CREDENTIAL_REF,
		identity: Pick<ResolveRequest, "owner" | "imports"> = {},
	) =>
		createCloudflareWorkerVersionAdapter(
			{
				...identity,
				accountId: baseline.accountId,
				resolveCredential,
				mutationJournal: journal,
				async verifyWorkerControl(input) {
					return (
						state.approved &&
						input.accountId === baseline.accountId &&
						input.scriptName === baseline.scriptName
					);
				},
			},
			transport,
			credentialRef,
		);
	const calls = () => used.flatMap((each) => each.calls);
	return {
		state,
		use,
		connect,
		adapter: connect(),
		unresolved: () => [...entries.keys()].filter((id) => !acknowledged.has(id)),
		calls,
		writes: () => calls().filter((c) => c.method !== "GET"),
	};
}

describe("Cloudflare immutable Worker versions against the hand-authored pact", () => {
	it("adopts the pinned version and uploads the approved completed module without routing traffic", async () => {
		const f = versionFixture();
		await expect(
			f.connect("owner://invalid/path").adopt(selected),
		).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
		expect(f.calls()).toHaveLength(0);
		await expect(f.adapter.adopt(selected)).resolves.toEqual(selected);
		await expect(
			f.connect("hobo-secret://cloudflare/owner").adopt(selected),
		).resolves.toEqual(selected);
		expect(f.writes()).toEqual([]);
		await expect(
			f.adapter.upload(moduleUpload, `${moduleText}changed`),
		).rejects.toMatchObject({ code: "INTEGRITY_MISMATCH" });
		await expect(f.adapter.upload(moduleUpload, moduleText)).resolves.toEqual(
			selected,
		);
		await expect(
			f.connect().upload(moduleUpload, moduleText),
		).rejects.toMatchObject({
			code: "UNKNOWN_OUTCOME",
		});
		expect(f.writes()).toHaveLength(1);
		expect(f.writes()[0]).toMatchObject({
			path: `${scriptPath}/versions`,
			method: "POST",
		});
		expect(f.writes()[0]?.body).toContain(moduleText);
		expect(f.writes()[0]?.body).toContain(JSON.stringify(bindingRows));
		expect(f.writes()[0]?.body).toContain(JSON.stringify(workerExports));
	});
	it.each([
		"settings: read a Worker without an owner's tag",
		"settings: read another owner's tag",
	])(
		"neither uploads to nor shifts a Worker of someone else (%s)",
		async (settings) => {
			const f = versionFixture({ settings });
			const adapter = f.connect(CREDENTIAL_REF, { owner: OWNER });
			for (const change of [
				() => adapter.upload(moduleUpload, moduleText),
				() => adapter.shift(step(5)),
			])
				await expect(change()).rejects.toMatchObject({
					code: "RESOLVER_OWNERSHIP_UNPROVEN",
				});
			expect(f.writes()).toEqual([]);
		},
	);
	it("uploads to and shifts a Worker that carries the owner's tag or was imported", async () => {
		for (const [settings, imports] of [
			["settings: read the owner's tag", undefined],
			["settings: read a Worker without an owner's tag", ["shop"]],
		] as const) {
			const f = versionFixture({
				settings,
				after: listedAfter("send 5% to the candidate"),
			});
			const { owner, imports: imported } = parseResolveRequest({
				...request(CLOUDFLARE_WORKERS_PRODUCT_ID),
				...(imports === undefined ? undefined : { imports }),
			});
			const adapter = f.connect(CREDENTIAL_REF, {
				...(owner === undefined ? undefined : { owner }),
				...(imported === undefined ? undefined : { imports: imported }),
			});
			await expect(adapter.upload(moduleUpload, moduleText)).resolves.toEqual(
				selected,
			);
			await expect(adapter.shift(step(5))).resolves.toMatchObject({
				status: "observed",
			});
		}
	});
	it("reads exact 95/5, 75/25 and 0/100 allocations, then restores the compatible predecessor", async () => {
		const f = versionFixture();
		const before = await f.adapter.inspect(step(5));
		expect(before).toMatchObject({
			status: "pending",
			previousPercent: 100,
			candidatePercent: 0,
		});
		expect(f.writes()).toEqual([]);
		let id = before.deploymentId;
		let listed = SERVING_PREDECESSOR;
		for (const [percent, label] of [
			[5, "send 5% to the candidate"],
			[25, "send 25% to the candidate"],
			[100, "send all traffic to the candidate"],
			[0, "restore all traffic to the predecessor"],
		] as const) {
			f.use({ before: listed, after: listedAfter(label) });
			listed = listedAfter(label);
			const plan = step(percent, id);
			const observed =
				percent === 0
					? await f.adapter.restore(plan)
					: await f.adapter.shift(plan);
			expect(observed).toMatchObject({
				status: "observed",
				previousVersionId: baseline.versionId,
				candidateVersionId: selected.versionId,
				candidatePercent: percent,
				previousPercent: 100 - percent,
			});
			expect(observed.deploymentId).toBe(observed.requestedDeploymentId);
			expect(observed.deploymentId).not.toBe(id);
			id = observed.deploymentId;
		}
		expect(f.writes().map((call) => call.path)).toEqual(
			Array(4).fill(`${scriptPath}/deployments`),
		);
		const allocations = f
			.writes()
			.map((call) => (isJsonObject(call.body) ? call.body.versions : null));
		expect(allocations).toEqual([
			[
				{ version_id: baseline.versionId, percentage: 95 },
				{ version_id: selected.versionId, percentage: 5 },
			],
			[
				{ version_id: baseline.versionId, percentage: 75 },
				{ version_id: selected.versionId, percentage: 25 },
			],
			[{ version_id: selected.versionId, percentage: 100 }],
			[{ version_id: baseline.versionId, percentage: 100 }],
		]);
	});
	it("reconciles a lost response and delayed propagation without a duplicate or overlapping write", async () => {
		const f = versionFixture();
		f.state.lost = true;
		const first = await f.adapter.shift(step(5));
		expect(first).toMatchObject({
			status: "pending",
			candidatePercent: 0,
			deploymentId: cloudflareId(30),
		});
		expect(JSON.stringify(first)).not.toContain(LEAKED_TOKEN);
		await expect(f.connect().shift(step(5))).resolves.toEqual(first);
		const pending = f.unresolved();
		expect(pending).toHaveLength(2);
		await expect(f.connect().shift(step(25))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		f.use({ before: listedAfter("send 5% to the candidate") });
		await expect(f.connect().shift(step(5))).resolves.toMatchObject({
			status: "observed",
			candidatePercent: 5,
			deploymentId: cloudflareId(31),
		});
		for (const id of pending) expect(f.unresolved()).not.toContain(id);
		expect(f.writes()).toHaveLength(1);
	});
	it("refuses a deleted predecessor without deploying code or routing to a substitute", async () => {
		const f = versionFixture({
			after: listedAfter("send all traffic to the candidate in one step"),
		});
		const result = await f.adapter.shift(step(100));
		f.use({
			before: listedAfter("send all traffic to the candidate in one step"),
			predecessor: "versions: get the predecessor after it was deleted",
		});
		await expect(
			f.adapter.restore(step(0, result.deploymentId)),
		).rejects.toMatchObject({ code: "RECOVERY_UNAVAILABLE" });
		expect(f.writes()).toHaveLength(1);
	});
	it("rejects an unapproved account, second script or invalid weight before I/O", async () => {
		const f = versionFixture();
		await expect(
			f.adapter.shift({ ...step(5), candidatePercent: 8 }),
		).rejects.toMatchObject({ code: "INVALID_ALLOCATION" });
		await expect(
			f.adapter.shift({
				...step(5),
				candidate: { ...selected, scriptName: "shop-candidate" },
			}),
		).rejects.toMatchObject({ code: "WRONG_TARGET" });
		await expect(
			f.adapter.adopt({ ...selected, accountId: "b".repeat(32) }),
		).rejects.toMatchObject({ code: "WRONG_TARGET" });
		expect(f.calls()).toHaveLength(0);
	});
	it("refuses a step the control check does not approve", async () => {
		const f = versionFixture();
		f.state.approved = false;
		await expect(f.adapter.shift(step(5))).rejects.toMatchObject({
			code: "APPROVAL_REQUIRED",
		});
		expect(f.writes()).toEqual([]);
	});
	it.each([
		[
			"a deployment another writer made between reads",
			{
				afterFirstRead: true,
				after: "deployments: list a deployment another writer made",
			},
			"STALE_PLAN",
		],
		[
			"a deleted candidate",
			{ candidate: "versions: get the candidate after it was deleted" },
			"WRONG_TARGET",
		],
		[
			"a candidate with another etag",
			{ candidate: "versions: get the candidate with another etag" },
			"INTEGRITY_MISMATCH",
		],
		[
			"a candidate with a new migration tag",
			{ candidate: "versions: get the candidate with a new migration tag" },
			"INCOMPATIBLE_BINDINGS",
		],
		[
			"a candidate with a renamed class",
			{ candidate: "versions: get the candidate with a renamed class" },
			"INCOMPATIBLE_BINDINGS",
		],
		[
			"a candidate with KV-backed Durable Object storage",
			{
				candidate:
					"versions: get the candidate with KV-backed Durable Object storage",
			},
			"INCOMPATIBLE_BINDINGS",
		],
		[
			"versions whose Durable Object expects a transfer",
			{
				predecessor:
					"versions: get the predecessor while its Durable Object expects a transfer",
				candidate:
					"versions: get the candidate while its Durable Object expects a transfer",
			},
			"INCOMPATIBLE_BINDINGS",
		],
		[
			"a candidate without bindings",
			{ candidate: "versions: get the candidate without bindings" },
			"INCOMPATIBLE_BINDINGS",
		],
	] as const)("refuses unverified changes: %s", async (_, scenario, code) => {
		const f = versionFixture(scenario);
		await expect(f.adapter.shift(step(5))).rejects.toMatchObject({ code });
		expect(f.writes()).toEqual([]);
	});
});
