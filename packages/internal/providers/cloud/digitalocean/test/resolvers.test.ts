import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	HttpTransport,
	ResolveOutcome,
	ResolveRequest,
	ResourceResolver,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import {
	parseResolveOutcome,
	parseResolveRequest,
	ResolverError,
} from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	DIGITALOCEAN_API_HOST,
	DIGITALOCEAN_APP_JOB_PRODUCT_ID,
	DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
	DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
	DIGITALOCEAN_DEFAULT_BINDINGS,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
	DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID,
	DIGITALOCEAN_NETWORK_PRODUCT_IDS,
	DIGITALOCEAN_RESOLVED_PRODUCT_IDS,
	DIGITALOCEAN_SPACES_PRODUCT_ID,
	DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS,
	type DigitalOceanResolverOptions,
	digitaloceanResolverRegistry,
	digitaloceanResolvers,
	guardedDigitalOceanTransport,
	guardedSpacesTransport,
	redactDigitalOceanText,
} from "../src/index.js";
import {
	assertWorldsHonouredThePact,
	changedBy,
	createdOnce,
	DIGITALOCEAN_API_PACT,
	DIGITALOCEAN_FUNCTIONS_PACT,
	DIGITALOCEAN_PACT_TOKEN,
	DIGITALOCEAN_SPACES_PACT,
	digitaloceanWorld,
	pactInState,
} from "./support/pact-world.js";

afterEach(assertWorldsHonouredThePact);

const packageRoot = dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(
		join(packageRoot, "../contracts/provider-digitalocean-boundary.pact.json"),
		"utf8",
	),
);

const CREDENTIAL_REF = "owner://DIGITALOCEAN_TOKEN";
const TOKEN = DIGITALOCEAN_PACT_TOKEN;
// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
/** A 40-character token-shaped string, as providers echo them in error text. */
const LEAKED_TOKEN = "abcdefghij0123456789ABCDEFGHIJ0123456789";

type Rec = JsonObject;

interface RecordedCall {
	readonly method: string;
	readonly host: string;
	readonly path: string;
	readonly search: string;
	readonly body: string | undefined;
	readonly headers: Readonly<Record<string, string>>;
}

interface Fake {
	readonly transport: HttpTransport;
	readonly calls: readonly RecordedCall[];
	countOf(method: string, path: string): number;
}

function record(request: TransportRequest): RecordedCall {
	const url = new URL(request.url);
	return {
		method: request.method,
		host: url.hostname,
		path: url.pathname,
		search: url.search,
		body: request.body,
		headers: request.headers,
	};
}

function observed(world: PactWorld): Fake {
	const calls: RecordedCall[] = [];
	return {
		transport: async (request) => {
			calls.push(record(request));
			return world.transport(request);
		},
		calls,
		countOf(method, path) {
			return calls.filter(
				(call) => call.method === method && call.path === path,
			).length;
		},
	};
}

function apiWorld(state: string, lifecycle?: PactLifecycle): Fake {
	return observed(digitaloceanWorld(state, { lifecycle }));
}

function namespaceHostAnswering(namespace: Rec): Fake {
	const calls: RecordedCall[] = [];
	const answer: HttpTransport = async (request) => {
		calls.push(record(request));
		return json(200, { namespace });
	};
	return {
		transport: answer,
		calls,
		countOf(method, path) {
			return calls.filter(
				(call) => call.method === method && call.path === path,
			).length;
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

function bodyOf(call: RecordedCall): Rec {
	return call.body === undefined ? {} : parseJsonObject(call.body);
}

/** A Spaces key pair. Never the control-plane token — that is the point. */
const SPACES_KEYS = Object.freeze({
	accessKeyId: "DO00FAKEACCESSKEYID12",
	secretAccessKey: "fake-spaces-secret-access-key-0123456789",
});

/** A fixed signing instant, so a SigV4 signature is reproducible in a test. */
const NOW_MS = Date.parse("2026-08-19T12:00:00.000Z");

function options(
	overrides: Partial<DigitalOceanResolverOptions> = {},
): DigitalOceanResolverOptions {
	return {
		resolveCredential: async () => TOKEN,
		resolveSpacesCredential: async () => SPACES_KEYS,
		nowMs: NOW_MS,
		...overrides,
	};
}

function resolverFor(
	productId: string,
	overrides: Partial<DigitalOceanResolverOptions> = {},
): ResourceResolver {
	const resolver = digitaloceanResolverRegistry(options(overrides)).get(
		productId,
	);
	if (resolver === undefined) {
		throw new Error(`no resolver registered for ${productId}`);
	}
	return resolver;
}

function request(input: {
	readonly slot: string;
	readonly productId: string;
	readonly logicalId: string;
	readonly physicalId?: string;
	readonly desired?: Rec;
}): ResolveRequest {
	return parseResolveRequest({
		ref: {
			slot: input.slot,
			productId: input.productId,
			logicalId: input.logicalId,
			...(input.physicalId !== undefined
				? { physicalId: input.physicalId }
				: undefined),
		},
		desired: input.desired ?? {},
		credentialRef: CREDENTIAL_REF,
	});
}

async function codeOf(run: () => Promise<void>): Promise<string> {
	try {
		await run();
	} catch (error) {
		if (error instanceof ResolverError) return error.code;
		throw error;
	}
	return "NO_ERROR_THROWN";
}

async function messageOf(run: () => Promise<void>): Promise<string> {
	try {
		await run();
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
	return "NO_ERROR_THROWN";
}

/** Every outcome must survive core's outcome parse boundary. */
function checked(outcome: ResolveOutcome): ResolveOutcome {
	return parseResolveOutcome(outcome);
}

const DATABASES = "/v2/databases";
const DROPLETS = "/v2/droplets";
const LOAD_BALANCERS = "/v2/load_balancers";
const APPS = "/v2/apps";
const listOf = (path: string) => `GET ${path}?page=1&per_page=200`;

const createdOnceIn = (
	state: string,
	collection: string,
	afterCreate: string,
): Fake =>
	apiWorld(
		state,
		createdOnce({
			create: `POST ${collection}`,
			list: listOf(collection),
			afterCreate: `${state}: ${afterCreate}`,
		}),
	);

const POSTGRES_REQUEST = {
	slot: "data",
	productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
	logicalId: "ledger",
	desired: { region: "nyc3", size: "db-s-1vcpu-1gb" },
} as const;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// App Platform components
// ---------------------------------------------------------------------------

const APPS_PATH = "/v2/apps";
const APP_NAME = "shop";
const APP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const WORKER_COMPONENT = Object.freeze({
	image: { registry_type: "DOCR", repository: "worker", tag: "v1" },
	instance_size_slug: "apps-s-1vcpu-1gb",
	instance_count: 2,
});

function componentRequest(
	productId: string,
	logicalId: string,
	desired: Rec = {},
): ResolveRequest {
	return request({
		slot: "service",
		productId,
		logicalId,
		desired: {
			appName: APP_NAME,
			component: WORKER_COMPONENT,
			...desired,
		},
	});
}

const shopWorld = (state: string): Fake =>
	apiWorld(
		state,
		changedBy({
			write: `PUT ${APPS_PATH}/${APP_ID}`,
			list: listOf(APPS_PATH),
			afterWrite: `${state}: list apps after worker-one was added`,
		}),
	);
const appWorld = () => shopWorld("apps hold shop");
const emptyWorld = () => apiWorld("apps absent");

function specOf(fake: Fake): Rec {
	const writes = fake.calls.filter((call) => call.method === "PUT");
	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	return bodyOf(writes[writes.length - 1] as RecordedCall).spec as Rec;
}

describe("App Platform components converge inside the app that owns them", () => {
	it.each([
		["worker", DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "workers"],
		["job", DIGITALOCEAN_APP_JOB_PRODUCT_ID, "jobs"],
	] as const)("adds a %s to an existing app", async (noun, productId, key) => {
		const fake = appWorld();
		const resolver = resolverFor(productId);
		const outcome = parseResolveOutcome(
			await resolver.reconcile(
				componentRequest(productId, `${noun}-one`),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("create");
		expect(outcome.physicalId).toBe(`${APP_ID}/${key}/${noun}-one`);
		expect(outcome.outputs.componentKind).toBe(noun);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		const written = specOf(fake)[key] as Rec[];
		expect(written.map((item) => item.name)).toEqual([`${noun}-one`]);
	});

	/** The property the whole design exists to have. */
	it("reconciles twice into one component and one write", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		const first = await resolver.reconcile(
			componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
			fake.transport,
		);
		const second = parseResolveOutcome(
			await resolver.reconcile(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
				fake.transport,
			),
		);
		expect(first.action).toBe("create");
		expect(second.action).toBe("adopt");
		expect(fake.countOf("PUT", `${APPS_PATH}/${APP_ID}`)).toBe(1);
	});

	/**
	 * The load-bearing rule. A component resolver rewrites the whole spec, so
	 * everything it does not own has to survive the round trip — otherwise
	 * adding a worker would silently delete the app's services.
	 */
	it("carries every part of the spec it does not own through the write", async () => {
		const fake = apiWorld("apps hold shop with a database and a domain");
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		await resolver.reconcile(
			componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
			fake.transport,
		);
		const spec = specOf(fake);
		expect(spec.name).toBe(APP_NAME);
		expect(spec.region).toBe("nyc");
		expect(spec.services).toEqual([{ name: "web", instance_count: 1 }]);
		expect(spec.databases).toEqual([{ name: "db", engine: "PG" }]);
		expect(spec.domains).toEqual([{ domain: "shop.example" }]);
	});

	it("leaves a sibling component of the same kind alone", async () => {
		const fake = shopWorld("apps hold shop with another worker");
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		await resolver.reconcile(
			componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
			fake.transport,
		);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		const workers = specOf(fake).workers as Rec[];
		expect(workers.map((item) => item.name).sort()).toEqual([
			"other-worker",
			"worker-one",
		]);
		expect(workers.find((item) => item.name === "other-worker")).toEqual({
			name: "other-worker",
			instance_count: 5,
		});
	});

	it("updates a component in place when its body changed", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		await resolver.reconcile(
			componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
			fake.transport,
		);
		const scaled = parseResolveOutcome(
			await resolver.reconcile(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one", {
					component: { ...WORKER_COMPONENT, instance_count: 4 },
				}),
				fake.transport,
			),
		);
		expect(scaled.action).toBe("update");
		expect(scaled.outputs.instanceCount).toBe(4);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		const workers = specOf(fake).workers as Rec[];
		expect(workers).toHaveLength(1);
	});

	/**
	 * The refusal that keeps this resolver from racing the one that owns the
	 * app. A component cannot bring an app into being.
	 */
	it("refuses to create the app it would live in", async () => {
		const fake = emptyWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		const message = await messageOf(() =>
			resolver.reconcile(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
				fake.transport,
			),
		);
		expect(message).toContain("app-platform-service");
		expect(fake.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
	});

	it("refuses a request that names no app", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		const bare = request({
			slot: "service",
			productId: DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
			logicalId: "worker-one",
			desired: { component: WORKER_COMPONENT },
		});
		expect(await codeOf(() => resolver.reconcile(bare, fake.transport))).toBe(
			"RESOLVER_PRODUCT_UNSUPPORTED",
		);
	});

	it("refuses a request that carries no component body", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		const bare = request({
			slot: "service",
			productId: DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
			logicalId: "worker-one",
			desired: { appName: APP_NAME },
		});
		expect(await codeOf(() => resolver.reconcile(bare, fake.transport))).toBe(
			"RESOLVER_PRODUCT_UNSUPPORTED",
		);
	});

	it("says out loud that concurrent component writes would race", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		const outcome = parseResolveOutcome(
			await resolver.reconcile(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
				fake.transport,
			),
		);
		expect(outcome.diagnostics.join(" ")).toContain("read-modify-write");
	});

	it("removes only its own component, leaving the app standing", async () => {
		const fake = shopWorld("apps hold shop with another worker");
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		await resolver.reconcile(
			componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
			fake.transport,
		);
		await resolver.delete(
			componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
			fake.transport,
		);
		const spec = specOf(fake);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		expect((spec.workers as Rec[]).map((item) => item.name)).toEqual([
			"other-worker",
		]);
		expect(spec.services).toEqual([{ name: "web", instance_count: 1 }]);
		// Never the app itself.
		expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(
			0,
		);
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("treats an already-absent component as a successful delete", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		await expect(
			resolver.delete(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
				fake.transport,
			),
		).resolves.toBeUndefined();
		expect(fake.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("treats a missing app as an already-successful delete", async () => {
		const fake = emptyWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		await expect(
			resolver.delete(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
				fake.transport,
			),
		).resolves.toBeUndefined();
	});

	it("reads back nothing when the component is not in the app", async () => {
		const fake = appWorld();
		const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
		expect(
			await resolver.read(
				componentRequest(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, "worker-one"),
				fake.transport,
			),
		).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

const NAMESPACE_ID = "cccccccc-dddd-eeee-ffff-000000000000";
const NAMESPACE = "fn-cccccccc-dddd-eeee-ffff-000000000000";
const FAAS_HOST = "faas-nyc1-2ef2e6cc.doserverless.co";
const ACTION_PATH = `/api/v1/namespaces/${NAMESPACE}/actions/greet`;
/** The namespace key is material: it belongs in one header and nowhere else. */
const NAMESPACE_KEY = "d1zcd455h01mqjfs4s2eaewyejehi5f2uj4etqq3h7cera8iwkub";

const ACTION = Object.freeze({
	exec: Object.freeze({
		kind: "nodejs:default",
		code: "function main(){return{body:'hi'}}",
	}),
	limits: Object.freeze({ timeout: 3000, memory: 256 }),
	annotations: Object.freeze([
		Object.freeze({ key: "web-export", value: true }),
	]),
});

function functionRequest(desired: Rec = {}): ResolveRequest {
	return request({
		slot: "service",
		productId: DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		logicalId: "greet",
		desired: { namespaceId: NAMESPACE_ID, action: ACTION, ...desired },
	});
}

const NO_ACTION = "functions namespace prod holds no greet action";
const ACTION_READ = `GET ${ACTION_PATH}?code=true`;
const ACTION_WRITE = `PUT ${ACTION_PATH}?overwrite=true`;
const ACTION_DELETE = `DELETE ${ACTION_PATH}`;
const ACTION_ABSENT_ON_DELETE = `${NO_ACTION}: delete the greet action, which does not exist`;

function functionsWorld(): Fake {
	return observed(
		digitaloceanWorld(NO_ACTION, {
			pact: DIGITALOCEAN_FUNCTIONS_PACT,
			lifecycle: {
				initial: "absent",
				created: "written",
				creates: [ACTION_WRITE],
				identity: "client-supplied",
				transitions: { [ACTION_WRITE]: "written", [ACTION_DELETE]: "deleted" },
				answers: {
					absent: { [ACTION_DELETE]: ACTION_ABSENT_ON_DELETE },
					written: {
						[ACTION_READ]: `${NO_ACTION}: read the greet action after it was written`,
					},
					deleted: { [ACTION_DELETE]: ACTION_ABSENT_ON_DELETE },
				},
			},
		}),
	);
}

describe("the Functions resolver converges an action on its namespace host", () => {
	it("creates a function that is not there", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		const outcome = parseResolveOutcome(
			await resolver.reconcile(functionRequest(), fake.transport),
		);
		expect(outcome.action).toBe("create");
		expect(outcome.physicalId).toBe(`${NAMESPACE}/greet`);
		expect(outcome.outputs.runtime).toBe("nodejs:default");
		expect(outcome.outputs.url).toContain(`https://${FAAS_HOST}/api/v1/web/`);
	});

	/**
	 * The property the whole design exists to have, and the one an earlier
	 * revision said was unobtainable here. `PUT ?overwrite=true` is
	 * create-or-replace, so the second pass finds the action equal and writes
	 * nothing.
	 */
	it("reconciles twice into one function and one write", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		const first = await resolver.reconcile(functionRequest(), fake.transport);
		const second = parseResolveOutcome(
			await resolver.reconcile(functionRequest(), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.action).toBe("adopt");
		expect(fake.countOf("PUT", ACTION_PATH)).toBe(1);
	});

	it("writes with overwrite=true, which is what makes the PUT convergent", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await resolver.reconcile(functionRequest(), fake.transport);
		const put = fake.calls.find((call) => call.method === "PUT");
		expect(
			// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
			new URLSearchParams((put as RecordedCall).search).get("overwrite"),
		).toBe("true");
	});

	/**
	 * The two credentials never cross. The personal access token addresses the
	 * control plane; the namespace key addresses the namespace host.
	 */
	it("keeps the control-plane token off the namespace host, and the key off the control plane", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await resolver.reconcile(functionRequest(), fake.transport);
		const controlPlane = fake.calls.filter(
			(call) => call.host === "api.digitalocean.com",
		);
		const namespaceHost = fake.calls.filter((call) => call.host === FAAS_HOST);
		expect(controlPlane.length).toBeGreaterThan(0);
		expect(namespaceHost.length).toBeGreaterThan(0);
		for (const call of controlPlane) {
			expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
			expect(JSON.stringify(call)).not.toContain(NAMESPACE_KEY);
		}
		for (const call of namespaceHost) {
			expect(call.headers.authorization).toMatch(/^Basic /u);
			expect(call.headers.authorization).not.toContain(TOKEN);
		}
	});

	it("never publishes the namespace key", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		const outcome = parseResolveOutcome(
			await resolver.reconcile(functionRequest(), fake.transport),
		);
		expect(JSON.stringify(outcome.outputs)).not.toContain(NAMESPACE_KEY);
		expect(JSON.stringify(outcome.diagnostics)).not.toContain(NAMESPACE_KEY);
		for (const call of fake.calls) {
			expect(`${call.path}${call.search}`).not.toContain(NAMESPACE_KEY);
		}
	});

	/** Platform-added annotations are not drift, or every pass would re-PUT. */
	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("does not read the platform's own annotations as drift", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await resolver.reconcile(functionRequest(), fake.transport);
		await resolver.reconcile(functionRequest(), fake.transport);
		await resolver.reconcile(functionRequest(), fake.transport);
		expect(fake.countOf("PUT", ACTION_PATH)).toBe(1);
	});

	it("rewrites the action when the code actually changed", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await resolver.reconcile(functionRequest(), fake.transport);
		const changed = parseResolveOutcome(
			await resolver.reconcile(
				functionRequest({
					action: {
						...ACTION,
						exec: {
							...ACTION.exec,
							code: "function main(){return{body:'yo'}}",
						},
					},
				}),
				fake.transport,
			),
		);
		expect(changed.action).toBe("update");
		expect(fake.countOf("PUT", ACTION_PATH)).toBe(2);
	});

	it("refuses a request that names no namespace", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		const bare = request({
			slot: "service",
			productId: DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
			logicalId: "greet",
			desired: { action: ACTION },
		});
		expect(await codeOf(() => resolver.reconcile(bare, fake.transport))).toBe(
			"RESOLVER_PRODUCT_UNSUPPORTED",
		);
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses a request that carries no exec block", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		expect(
			await codeOf(() =>
				resolver.reconcile(
					functionRequest({ action: { limits: { memory: 256 } } }),
					fake.transport,
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(fake.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
	});

	it("refuses to create the namespace it would live in", async () => {
		const fake = observed(
			digitaloceanWorld("functions namespace is missing", {
				pact: DIGITALOCEAN_FUNCTIONS_PACT,
			}),
		);
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		const message = await messageOf(() =>
			resolver.reconcile(functionRequest(), fake.transport),
		);
		expect(message).toContain("billed and region-pinned");
		expect(fake.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
	});

	/**
	 * The namespace host is not a constant, so the guard cannot allowlist it
	 * ahead of time. It comes from DigitalOcean's own control plane, and a host
	 * that is not shaped like a Functions host is refused rather than dialled
	 * with the namespace's credentials.
	 */
	it("refuses a control-plane answer pointing somewhere that is not a Functions host", async () => {
		const fake = namespaceHostAnswering({
			api_host: "https://evil.example.com",
			namespace: NAMESPACE,
			uuid: NAMESPACE_ID,
			key: NAMESPACE_KEY,
			label: "prod",
			region: "nyc1",
		});
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await expect(
			resolver.reconcile(functionRequest(), fake.transport),
		).rejects.toThrow(/doserverless/u);
		expect(
			fake.calls.every((call) => call.host === "api.digitalocean.com"),
		).toBe(true);
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("treats an already-absent function as a successful delete", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await expect(
			resolver.delete(functionRequest(), fake.transport),
		).resolves.toBeUndefined();
	});

	it("deletes a function it created, and reads back absent afterwards", async () => {
		const fake = functionsWorld();
		const resolver = resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID);
		await resolver.reconcile(functionRequest(), fake.transport);
		await resolver.delete(functionRequest(), fake.transport);
		expect(
			await resolver.read(functionRequest(), fake.transport),
		).toBeUndefined();
	});
});

describe("the registry covers exactly the products that can converge", () => {
	it("registers a resolver for every resolved product id", () => {
		const registry = digitaloceanResolverRegistry(options());
		for (const productId of [
			...DIGITALOCEAN_RESOLVED_PRODUCT_IDS,
			...DIGITALOCEAN_NETWORK_PRODUCT_IDS,
		]) {
			expect(registry.get(productId)?.productId).toBe(productId);
		}
	});

	it("registers nothing for a product with no convergent path", () => {
		const registry = digitaloceanResolverRegistry(options());
		for (const productId of DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS) {
			expect(registry.get(productId)).toBeUndefined();
		}
		expect(DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS).toEqual([]);
	});

	it("accounts for every catalogued product exactly once", () => {
		const catalogued = new Set(
			Object.values(DIGITALOCEAN_DEFAULT_BINDINGS)
				.flatMap((entries) => [...(entries ?? [])])
				.flatMap((entry) =>
					entry.productId === undefined ? [] : [entry.productId],
				),
		);
		const accounted = [
			...DIGITALOCEAN_RESOLVED_PRODUCT_IDS,
			...DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS,
		].sort();
		expect(accounted).toEqual([...catalogued].sort());
		expect(new Set(accounted).size).toBe(accounted.length);
	});

	it("lists resolvers in id order, not construction order", () => {
		const ids = digitaloceanResolvers(options()).map(
			(resolver) => resolver.productId,
		);
		expect(ids).toEqual([...ids].sort());
	});

	it("stamps the provider target on every resolver", () => {
		for (const resolver of digitaloceanResolvers(options())) {
			expect(resolver.providerId).toBe("digitalocean");
		}
	});
});

describe("managed databases converge", () => {
	it("creates a cluster that is absent, then makes no second create", async () => {
		const fake = createdOnceIn(
			"databases absent",
			DATABASES,
			"list databases after the ledger create",
		);
		const resolver = resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(POSTGRES_REQUEST), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(request(POSTGRES_REQUEST), fake.transport),
		);

		expect(first.action).toBe("create");
		expect(second.action).toBe("adopt");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("POST", DATABASES)).toBe(1);
	});

	it("matches the reconcile-twice interaction the pact records", async () => {
		const interaction = pact.interactions.find(
			(entry: { description: string }) =>
				entry.description ===
				"reconcile a managed postgres cluster twice: one create call, one stable physicalId",
		);
		const fake = createdOnceIn(
			"databases absent",
			DATABASES,
			"list databases after the ledger create",
		);
		const resolver = resolverFor(interaction.request.body.productId);
		const first = checked(
			await resolver.reconcile(
				request({
					slot: "data",
					productId: interaction.request.body.productId,
					logicalId: interaction.request.body.logicalId,
					desired: interaction.request.body.desired,
				}),
				fake.transport,
			),
		);
		const second = checked(
			await resolver.reconcile(
				request({
					slot: "data",
					productId: interaction.request.body.productId,
					logicalId: interaction.request.body.logicalId,
					physicalId: first.physicalId,
					desired: interaction.request.body.desired,
				}),
				fake.transport,
			),
		);
		expect(first.contract).toBe(interaction.response.body.contract);
		expect(first.action).toBe(interaction.response.body.action);
		expect(fake.countOf("POST", DATABASES)).toBe(
			interaction.response.body.createCalls,
		);
		expect(second.action).toBe(interaction.response.body.reconcileTwiceAction);
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("reports 'creating' as accepted, not confirmed", async () => {
		const fake = apiWorld("databases absent");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		);
		expect(outcome.diagnostics.join(" ")).toContain("accepted, not confirmed");
	});

	it("never puts the connection URI (which carries the password) in outputs", async () => {
		const fake = apiWorld("databases absent");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		);
		expect(JSON.stringify(outcome.outputs)).not.toContain("SUPERSECRET");
		expect("uri" in outcome.outputs).toBe(false);
		expect(outcome.outputs.host).toBe("ledger.db.ondigitalocean.com");
	});

	it("resizes an existing cluster rather than replacing it", async () => {
		const fake = apiWorld("databases hold the ledger cluster online");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request({
					...POSTGRES_REQUEST,
					desired: { region: "nyc3", size: "db-s-2vcpu-4gb" },
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("update");
		expect(fake.countOf("POST", DATABASES)).toBe(0);
		expect(
			fake.calls.some(
				(call) => call.method === "PUT" && call.path.endsWith("/resize"),
			),
		).toBe(true);
	});

	it("reports an immutable region drift instead of destroying the data", async () => {
		const fake = apiWorld("databases hold the ledger cluster in ams3");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).read(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		);
		expect(outcome?.action).not.toBe("replace");
		expect(outcome?.diagnostics.join(" ")).toContain("immutable");
	});

	it("routes valkey through the same collection with its own engine slug", async () => {
		const fake = apiWorld("databases absent");
		await resolverFor(DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID).reconcile(
			request({
				slot: "kv",
				productId: DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID,
				logicalId: "hot",
				desired: { region: "nyc3", size: "db-s-1vcpu-1gb" },
			}),
			fake.transport,
		);
		const create = fake.calls.find(
			(call) => call.method === "POST" && call.path === DATABASES,
		);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		expect(bodyOf(create as RecordedCall).engine).toBe("valkey");
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("deletes what exists and treats already-gone as success", async () => {
		const fake = apiWorld(
			"databases hold the ledger cluster online",
			changedBy({
				write: "DELETE /v2/databases/4f6d8a2e-6c9b-4b1e-9a51-1f3c2d7e8b90",
				list: listOf(DATABASES),
				afterWrite:
					"databases hold the ledger cluster online: list databases after the destroy",
			}),
		);
		const resolver = resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID);
		await resolver.delete(request(POSTGRES_REQUEST), fake.transport);
		await expect(
			resolver.delete(request(POSTGRES_REQUEST), fake.transport),
		).resolves.toBeUndefined();
		expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(
			1,
		);
	});

	it("read answers undefined for a cluster that is not there", async () => {
		const fake = apiWorld("databases absent");
		await expect(
			resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).read(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		).resolves.toBeUndefined();
	});
});

describe("a name that matches twice is refused, never guessed", () => {
	it("refuses rather than picking the first record", async () => {
		const fake = apiWorld("databases hold two clusters named ledger");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		);
		expect(message).toContain("more than one record");
		expect(fake.countOf("POST", DATABASES)).toBe(0);
	});
});

describe("droplets", () => {
	const dropletRequest = {
		slot: "web",
		productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
		logicalId: "edge-1",
		desired: {
			region: "nyc3",
			size: "s-1vcpu-1gb",
			image: "ubuntu-24-04-x64",
		},
	} as const;

	it("creates once and adopts thereafter", async () => {
		const fake = createdOnceIn(
			"droplets absent",
			DROPLETS,
			"list droplets after the edge-1 create",
		);
		const resolver = resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(dropletRequest), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(request(dropletRequest), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("POST", DROPLETS)).toBe(1);
	});

	it("refuses to invent an image, because an unrequested OS is not a default", async () => {
		const fake = apiWorld("droplets absent");
		const code = await codeOf(() =>
			resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
				request({
					...dropletRequest,
					desired: { region: "nyc3", size: "s-1vcpu-1gb" },
				}),
				fake.transport,
			),
		);
		expect(code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(fake.countOf("POST", DROPLETS)).toBe(0);
	});

	it("refuses to invent a region, because placement is a residency decision", async () => {
		const fake = apiWorld("droplets absent");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
				request({
					...dropletRequest,
					desired: { size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64" },
				}),
				fake.transport,
			),
		);
		expect(message).toContain("residency");
	});

	it("reports a size drift rather than powering off a running machine", async () => {
		const fake = apiWorld("droplets hold edge-1 active");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
				request({
					...dropletRequest,
					desired: {
						region: "nyc3",
						size: "s-2vcpu-4gb",
						image: "ubuntu-24-04-x64",
					},
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("adopt");
		expect(outcome.outputs.publicIpv4).toBe("203.0.113.7");
		expect(outcome.diagnostics.join(" ")).toContain("power-off");
	});

	it.each([
		["its region under location", { location: "sfo3" }, "is in nyc3"],
		["a tag the server lacks", { tags: ["guarded"] }, "requested tag guarded"],
	])("does not call a server ready with %s", async (_label, change, reason) => {
		const { region, ...rest } = dropletRequest.desired;
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
				request({
					...dropletRequest,
					desired: {
						...rest,
						...("location" in change ? undefined : { region }),
						...change,
					},
				}),
				apiWorld("droplets hold edge-1 active").transport,
			),
		);
		expect(outcome.outputs.ready).toBe(false);
		expect(outcome.diagnostics.join(" ")).toContain(reason);
	});

	it.each([
		["ubuntu-24-04-x64", { id: 7, slug: "ubuntu-24-04-x64" }, true],
		["7", { id: 7, slug: "ubuntu-24-04-x64" }, true],
		["ubuntu-24-04-x64", { id: 9, slug: null }, false],
	])("compares image %s with %o", async (image, observed, ready) => {
		const droplet = {
			id: 1,
			name: "edge-1",
			status: "active",
			image: observed,
		};
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
				request({
					...dropletRequest,
					desired: { ...dropletRequest.desired, image },
				}),
				async () => ({
					status: 200,
					headers: {},
					body: JSON.stringify({ droplets: [droplet] }),
				}),
			),
		);
		expect(outcome.outputs.ready).toBe(ready);
	});
});

describe("load balancers", () => {
	const lbRequest = {
		slot: "api",
		productId: DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
		logicalId: "public-lb",
		desired: { region: "nyc3" },
	} as const;

	it("creates with a stated default forwarding rule", async () => {
		const fake = apiWorld("load balancers absent");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID).reconcile(
				request(lbRequest),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("create");
		const create = fake.calls.find(
			(call) => call.method === "POST" && call.path === LOAD_BALANCERS,
		);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		expect(bodyOf(create as RecordedCall).forwarding_rules).toEqual([
			{
				entry_protocol: "http",
				entry_port: 80,
				target_protocol: "http",
				target_port: 80,
			},
		]);
	});

	it("sends the whole body on update, because DigitalOcean's PUT is a replace", async () => {
		const fake = apiWorld("load balancers hold public-lb on round robin");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID).reconcile(
				request({
					...lbRequest,
					desired: { region: "nyc3", algorithm: "least_connections" },
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("update");
		const put = fake.calls.find((call) => call.method === "PUT");
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		const body = bodyOf(put as RecordedCall);
		expect(body.algorithm).toBe("least_connections");
		expect(body.forwarding_rules).toBeDefined();
		expect(body.region).toBe("nyc3");
	});
});

describe("App Platform apps", () => {
	const appRequest = {
		slot: "web",
		productId: DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
		logicalId: "storefront",
		desired: {
			spec: {
				region: "nyc",
				services: [{ name: "web", instance_size_slug: "basic-xxs" }],
			},
		},
	} as const;

	it("creates the app and forces the spec name to the resolver's name", async () => {
		const fake = apiWorld("apps absent");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID).reconcile(
				request(appRequest),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("create");
		const create = fake.calls.find(
			(call) => call.method === "POST" && call.path === APPS,
		);
		// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
		expect((bodyOf(create as RecordedCall).spec as Rec).name).toBe(
			"storefront",
		);
	});

	it("makes no update call when the spec already matches, key order aside", async () => {
		const fake = apiWorld("apps hold storefront deployed");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID).reconcile(
				request(appRequest),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("adopt");
		expect(outcome.outputs.url).toBe("https://storefront.ondigitalocean.app");
		expect(outcome.diagnostics).toEqual([]);
		expect(fake.calls.some((call) => call.method === "PUT")).toBe(false);
	});

	it("refuses to invent a spec", async () => {
		const fake = apiWorld("apps absent");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID).reconcile(
				request({ ...appRequest, desired: {} }),
				fake.transport,
			),
		);
		expect(message).toContain("desired.spec");
	});
});

describe("credentials are locators and never leak", () => {
	it("sends the token in exactly one place: the authorization header", async () => {
		const fake = apiWorld("databases absent");
		const outcome = checked(
			await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		);
		for (const call of fake.calls) {
			expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
			expect(call.body ?? "").not.toContain(TOKEN);
			expect(call.path).not.toContain(TOKEN);
		}
		expect(JSON.stringify(outcome)).not.toContain(TOKEN);
	});

	it("refuses a credentialRef that is the token itself", async () => {
		const fake = apiWorld("databases absent");
		const resolver = resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID);
		const code = await codeOf(() =>
			resolver.reconcile(
				parseResolveRequest({
					ref: {
						slot: "data",
						productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
						logicalId: "ledger",
					},
					desired: { region: "nyc3", size: "db-s-1vcpu-1gb" },
					credentialRef: `dop_v1_${"a".repeat(40)}`,
				}),
				fake.transport,
			),
		);
		expect(code).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses when the host resolves the locator to nothing", async () => {
		const fake = apiWorld("databases absent");
		const code = await codeOf(() =>
			resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, {
				resolveCredential: async () => "",
			}).reconcile(request(POSTGRES_REQUEST), fake.transport),
		);
		expect(code).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("redacts token-shaped text out of provider error messages", async () => {
		const fake = apiWorld("databases refuse the ledger create");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request(POSTGRES_REQUEST),
				fake.transport,
			),
		);
		expect(message).not.toContain(LEAKED_TOKEN);
		expect(message).toContain("[redacted]");
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("redactDigitalOceanText truncates as well as scrubs", () => {
		expect(redactDigitalOceanText(LEAKED_TOKEN)).toBe("[redacted]");
		// Not token-shaped (no run of 20+ token characters), so this exercises
		// the truncation half rather than the scrubbing half.
		const chatty = "x ".repeat(25);
		expect(redactDigitalOceanText(chatty, 10)).toBe(`${chatty.slice(0, 10)}…`);
	});
});

describe("the transport guard bounds where a token can be sent", () => {
	it("refuses a host that is not api.digitalocean.com", async () => {
		const guarded = guardedDigitalOceanTransport(
			apiWorld("databases absent").transport,
		);
		await expect(
			guarded({
				method: "GET",
				url: "https://api.digitalocean.example/v2/databases",
				headers: {},
			}),
		).rejects.toThrow();
	});

	it("keeps every real call on the allowlisted host", async () => {
		const fake = apiWorld("databases absent");
		await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
			request(POSTGRES_REQUEST),
			fake.transport,
		);
		for (const call of fake.calls) {
			expect(call.host).toBe(DIGITALOCEAN_API_HOST);
			expect(call.path.startsWith("/v2/")).toBe(true);
		}
	});
});

describe("a bounded listing refuses rather than concluding 'absent'", () => {
	it("refuses when the page budget runs out before the collection ends", async () => {
		const fake = apiWorld("databases fill more than two pages");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, {
				maxListPages: 2,
			}).reconcile(request(POSTGRES_REQUEST), fake.transport),
		);
		expect(message).toContain("refuses to adopt or create");
		expect(fake.countOf("POST", DATABASES)).toBe(0);
		expect(fake.countOf("GET", DATABASES)).toBe(2);
	});

	it("refuses an unbounded page budget at construction time", () => {
		expect(() => digitaloceanResolvers(options({ maxListPages: 0 }))).toThrow();
	});
});

describe("Spaces is S3, on its own host with its own credential", () => {
	const SPACES_BUCKET = "/hobo-assets";

	const spacesWorld = (state: string, lifecycle?: PactLifecycle): Fake =>
		observed(
			digitaloceanWorld(state, {
				pact: DIGITALOCEAN_SPACES_PACT,
				lifecycle,
			}),
		);
	const absentBucket = () =>
		spacesWorld(
			"bucket hobo-assets absent",
			createdOnce({
				create: `PUT ${SPACES_BUCKET}`,
				list: `HEAD ${SPACES_BUCKET}`,
				afterCreate:
					"bucket hobo-assets absent: head the bucket after it was created",
				identity: "client-supplied",
			}),
		);

	const spacesRequest = {
		slot: "bucket",
		productId: DIGITALOCEAN_SPACES_PRODUCT_ID,
		logicalId: "hobo-assets",
		desired: { region: "nyc3" },
	} as const;

	it("creates a bucket that is absent, then makes no second create", async () => {
		const fake = absentBucket();
		const resolver = resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(spacesRequest), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(request(spacesRequest), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.action).toBe("adopt");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("PUT", SPACES_BUCKET)).toBe(1);
	});

	/**
	 * The load-bearing separation: Spaces gets a SigV4 signature computed from
	 * its own key pair, and the control-plane personal access token appears
	 * nowhere on this path.
	 */
	it("signs with SigV4 and never sends the control-plane token", async () => {
		const fake = absentBucket();
		await resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID).reconcile(
			request(spacesRequest),
			fake.transport,
		);
		expect(fake.calls.length).toBeGreaterThan(0);
		for (const call of fake.calls) {
			expect(call.host).toBe("nyc3.digitaloceanspaces.com");
			const auth = call.headers.authorization ?? "";
			expect(auth).toContain("AWS4-HMAC-SHA256");
			expect(auth).toContain(SPACES_KEYS.accessKeyId);
			expect(auth).not.toContain(TOKEN);
			expect(auth).not.toContain(SPACES_KEYS.secretAccessKey);
			expect(call.headers["x-amz-content-sha256"]).toBeDefined();
		}
	});

	it("is byte-stable, because the signing clock is injected", async () => {
		const run = async () => {
			const fake = absentBucket();
			await resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID).reconcile(
				request(spacesRequest),
				fake.transport,
			);
			return fake.calls.map((call) => call.headers.authorization);
		};
		expect(await run()).toEqual(await run());
	});

	/**
	 * The prerequisites are demanded on use, not on build: a registry is a
	 * catalog, and constructing one to reconcile a Postgres cluster must not
	 * fail for want of an object-storage key pair that will never be sent.
	 */
	it("builds the registry even without Spaces prerequisites", () => {
		const registry = digitaloceanResolverRegistry({
			resolveCredential: async () => TOKEN,
		});
		expect(
			registry.get(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID),
		).toBeDefined();
		expect(registry.get(DIGITALOCEAN_SPACES_PRODUCT_ID)).toBeDefined();
	});

	it("refuses on first use without an injected clock", async () => {
		const fake = absentBucket();
		const resolver = digitaloceanResolverRegistry({
			resolveCredential: async () => TOKEN,
			resolveSpacesCredential: async () => SPACES_KEYS,
		}).get(DIGITALOCEAN_SPACES_PRODUCT_ID);
		if (resolver === undefined) {
			throw new Error("expected spaces resolver");
		}
		const message = await messageOf(() =>
			resolver.reconcile(request(spacesRequest), fake.transport),
		);
		expect(message).toContain("nowMs");
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses on first use without a Spaces credential resolver", async () => {
		const fake = absentBucket();
		const resolver = digitaloceanResolverRegistry({
			resolveCredential: async () => TOKEN,
			nowMs: NOW_MS,
		}).get(DIGITALOCEAN_SPACES_PRODUCT_ID);
		if (resolver === undefined) {
			throw new Error("expected spaces resolver");
		}
		const message = await messageOf(() =>
			resolver.reconcile(request(spacesRequest), fake.transport),
		);
		expect(message).toContain("resolveSpacesCredential");
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses an incomplete key pair rather than half-signing", async () => {
		const fake = absentBucket();
		const code = await codeOf(() =>
			resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID, {
				resolveSpacesCredential: async () => ({
					accessKeyId: "only-half",
					secretAccessKey: "",
				}),
			}).reconcile(request(spacesRequest), fake.transport),
		);
		expect(code).toBe("RESOLVER_CREDENTIAL_MISSING");
		expect(fake.calls).toHaveLength(0);
	});

	/**
	 * Bucket names are global per region, so a 409 is somebody else's bucket.
	 * Adopting it would be worse than failing.
	 */
	it("reports a taken bucket name rather than adopting it", async () => {
		const fake = spacesWorld("bucket name hobo-assets taken");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID).reconcile(
				request(spacesRequest),
				fake.transport,
			),
		);
		expect(message).toContain("already taken");
	});

	it("refuses to empty a bucket to make a delete succeed", async () => {
		const fake = spacesWorld("bucket hobo-assets holds objects");
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID).delete(
				request(spacesRequest),
				fake.transport,
			),
		);
		expect(message).toContain("unbounded data loss");
	});

	// SAFETY: fixture/test or I/O boundary value is the named domain type after this assertion.
	it("treats an already-gone bucket as a successful delete", async () => {
		const fake = absentBucket();
		await expect(
			resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID).delete(
				request(spacesRequest),
				fake.transport,
			),
		).resolves.toBeUndefined();
	});

	it("refuses a Spaces host the guard does not name", async () => {
		const guarded = guardedSpacesTransport(
			spacesWorld("bucket hobo-assets absent").transport,
			"nyc3",
		);
		await expect(
			guarded({
				method: "HEAD",
				url: "https://ams3.digitaloceanspaces.com/hobo-assets",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 1024,
			}),
		).rejects.toThrow();
	});
});

describe("the pact refuses requests it does not record", () => {
	it("reports a list sent with another token as a header mismatch", async () => {
		const world = pactBackedTransport(
			pactInState(DIGITALOCEAN_API_PACT, "databases absent"),
		);
		await resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, {
			resolveCredential: async () => `dop_v1_${"0".repeat(64)}`,
		}).read(request(POSTGRES_REQUEST), world.transport);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});

	it("reports a create for an engine the pact does not record as a body mismatch", async () => {
		const world = pactBackedTransport(
			pactInState(DIGITALOCEAN_API_PACT, "databases absent"),
		);
		await resolverFor(DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID).reconcile(
			request({
				...POSTGRES_REQUEST,
				productId: DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID,
			}),
			world.transport,
		);
		expect(world.fidelityViolations()).toEqual([
			expect.objectContaining({
				kind: "body-mismatch",
				method: "POST",
				path: DATABASES,
			}),
		]);
	});
});
