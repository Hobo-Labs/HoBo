import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type HttpTransport,
	parseResolveOutcome,
	parseResolveRequest,
	type ResolveOutcome,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
	type TransportRequest,
	type TransportResponse,
} from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonString } from "@hobo/core/json-value";
import type { PactDocument } from "@hobo/testing-contract-harness";
import { type PactLifecycle, pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import {
	guardedHetznerTransport,
	guardedObjectStorageTransport,
	HETZNER_API_HOST,
	HETZNER_CLOUD_SERVER_PRODUCT_ID,
	HETZNER_DEFAULT_BINDINGS,
	HETZNER_EXCLUDED_SURFACES,
	HETZNER_LOAD_BALANCER_PRODUCT_ID,
	HETZNER_OBJECT_STORAGE_PRODUCT_ID,
	HETZNER_RESOLVED_PRODUCT_IDS,
	HETZNER_STORAGE_BOX_PRODUCT_ID,
	HETZNER_UNIFIED_API_HOST,
	HETZNER_UNRESOLVED_PRODUCT_IDS,
	HETZNER_VOLUME_PRODUCT_ID,
	type HetznerResolverOptions,
	hetznerResolverRegistry,
	hetznerResolvers,
	redactHetznerText,
} from "../src/index.js";
import {
	HETZNER_API_PACT,
	lifecycle,
	OBJECT_STORAGE_PACT,
	startingAt,
	steady,
	trackHetznerWorlds,
} from "./support/pact-hetzner.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const pact = parseJsonObject(
	readFileSync(
		join(packageRoot, "../contracts/provider-hetzner-boundary.pact.json"),
		"utf8",
	),
);

const CREDENTIAL_REF = "owner://HCLOUD_TOKEN";
/** A token-shaped project token. Never expected anywhere but one header. */
const TOKEN = "fakehetznerprojecttoken0123456789abcdefgh";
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

const world = trackHetznerWorlds();

function recording(serve: HttpTransport): Fake {
	const calls: RecordedCall[] = [];
	return {
		transport: async (request) => {
			calls.push(record(request));
			return serve(request);
		},
		calls,
		countOf(method, path) {
			return calls.filter(
				(call) => call.method === method && call.path === path,
			).length;
		},
	};
}

function replayed(pact: PactDocument, scenario: PactLifecycle): Fake {
	return recording(world(pact, scenario).transport);
}

function undocumented(answer: TransportResponse): Fake {
	return recording(async () => answer);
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

function nameFilter(call: RecordedCall): string | null {
	return new URLSearchParams(call.search).get("name");
}

/** An Object Storage key pair. Never the project token — that is the point. */
const OBJECT_STORAGE_KEYS = Object.freeze({
	accessKeyId: "FAKEHETZNEROBJACCESSKEY",
	secretAccessKey: "fake-object-storage-secret-key-0123456789",
});

/** A fixed signing instant, so a SigV4 signature is reproducible in a test. */
const NOW_MS = Date.parse("2026-08-19T12:00:00.000Z");

function options(
	overrides: Partial<HetznerResolverOptions> = {},
): HetznerResolverOptions {
	return {
		resolveCredential: async () => TOKEN,
		resolveObjectStorageCredential: async () => OBJECT_STORAGE_KEYS,
		resolveStorageBoxPassword: async () => STORAGE_BOX_PASSWORD,
		nowMs: NOW_MS,
		...overrides,
	};
}

function resolverFor(
	productId: string,
	overrides: Partial<HetznerResolverOptions> = {},
): ResourceResolver {
	const resolver = hetznerResolverRegistry(options(overrides)).get(productId);
	if (resolver === undefined) {
		throw new Error(`no resolver registered for ${productId}`);
	}
	return resolver;
}

const OWNER = `sha256:${"b".repeat(64)}`;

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
		owner: OWNER,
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

const SERVERS = "/v1/servers";
const LOAD_BALANCERS = "/v1/load_balancers";
const VOLUMES = "/v1/volumes";
const SERVER_LIST = `GET ${SERVERS}?name=api-1`;
const LB_LIST = `GET ${LOAD_BALANCERS}?name=public-lb`;
const VOLUME_LIST = `GET ${VOLUMES}?name=data-1`;

const SERVER = lifecycle(
	"absent",
	{
		absent: { [SERVER_LIST]: "no server is named api-1" },
		created: {
			[SERVER_LIST]: "server api-1 is initializing",
			[`GET ${SERVERS}/42`]: "server 42 is initializing",
		},
		running: { [SERVER_LIST]: "server api-1 is running in fsn1" },
	},
	{ [`POST ${SERVERS}`]: "created", [`DELETE ${SERVERS}/42`]: "absent" },
);

const LOAD_BALANCER = lifecycle(
	"absent",
	{
		absent: { [LB_LIST]: "no load balancer is named public-lb" },
		roundRobin: { [LB_LIST]: "load balancer public-lb uses round robin" },
		leastConnections: {
			[LB_LIST]: "load balancer public-lb uses least connections",
		},
	},
	{
		[`POST ${LOAD_BALANCERS}`]: "roundRobin",
		[`POST ${LOAD_BALANCERS}/7/actions/change_algorithm`]: "leastConnections",
	},
);

const VOLUME = lifecycle(
	"absent",
	{
		absent: { [VOLUME_LIST]: "no volume is named data-1" },
		creating: { [VOLUME_LIST]: "volume data-1 is being created" },
		small: { [VOLUME_LIST]: "volume data-1 holds 10 GB" },
		large: { [VOLUME_LIST]: "volume data-1 holds 50 GB" },
	},
	{
		[`POST ${VOLUMES}`]: "creating",
		[`POST ${VOLUMES}/500/actions/resize`]: "large",
	},
);

const SERVER_REQUEST = {
	slot: "web",
	productId: HETZNER_CLOUD_SERVER_PRODUCT_ID,
	logicalId: "api-1",
	desired: { location: "fsn1", serverType: "cx22", image: "ubuntu-24.04" },
} as const;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Storage Box
// ---------------------------------------------------------------------------

const STORAGE_BOX_PATH = "/v1/storage_boxes";
/** Material the host's custody hands over. Expected in one request body only. */
const STORAGE_BOX_PASSWORD = "c0rrect-horse-battery-staple";

function storageBoxRequest(desired: Rec = {}): ResolveRequest {
	return request({
		slot: "bucket",
		productId: HETZNER_STORAGE_BOX_PRODUCT_ID,
		logicalId: "backups",
		desired: {
			location: "fsn1",
			storageBoxType: "bx11",
			...desired,
		},
	});
}

const BOX_LIST = `GET ${STORAGE_BOX_PATH}?name=backups`;

const STORAGE_BOX = lifecycle(
	"absent",
	{
		absent: { [BOX_LIST]: "no storage box is named backups" },
		bx11: { [BOX_LIST]: "storage box backups is active as bx11" },
		bx21: { [BOX_LIST]: "storage box backups is active as bx21" },
	},
	{
		[`POST ${STORAGE_BOX_PATH}`]: "bx11",
		[`POST ${STORAGE_BOX_PATH}/42/actions/change_type`]: "bx21",
		[`DELETE ${STORAGE_BOX_PATH}/42`]: "absent",
	},
);

describe("the Storage Box resolver converges on the unified API", () => {
	it("creates a box that is not there, and reaches the unified host to do it", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		const outcome = parseResolveOutcome(
			await resolver.reconcile(storageBoxRequest(), fake.transport),
		);
		expect(outcome.action).toBe("create");
		expect(outcome.physicalId).toBe("42");
		expect(outcome.outputs.storageBoxType).toBe("bx11");
		expect(outcome.outputs.sftpEndpoint).toBe(
			"sftp://u123456.your-storagebox.de",
		);
		for (const call of fake.calls) {
			expect(call.host).toBe(HETZNER_UNIFIED_API_HOST);
		}
	});

	/** The property the whole design exists to have. */
	it("reconciles twice into one box and one create", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		const first = await resolver.reconcile(storageBoxRequest(), fake.transport);
		const second = parseResolveOutcome(
			await resolver.reconcile(storageBoxRequest(), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.action).toBe("adopt");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("POST", STORAGE_BOX_PATH)).toBe(1);
	});

	it("sends the password from the host's custody, and only in the create body", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		const outcome = parseResolveOutcome(
			await resolver.reconcile(storageBoxRequest(), fake.transport),
		);
		const create = fake.calls.find(
			(call) => call.method === "POST" && call.path === STORAGE_BOX_PATH,
		);
		if (create === undefined) {
			throw new Error("expected a storage box create call");
		}
		expect(bodyOf(create).password).toBe(STORAGE_BOX_PASSWORD);
		// Nowhere else: not in an output, not in a diagnostic, not in a URL.
		expect(JSON.stringify(outcome.outputs)).not.toContain(STORAGE_BOX_PASSWORD);
		expect(JSON.stringify(outcome.diagnostics)).not.toContain(
			STORAGE_BOX_PASSWORD,
		);
		for (const call of fake.calls) {
			expect(`${call.path}${call.search}`).not.toContain(STORAGE_BOX_PASSWORD);
		}
	});

	it("asks the host for the password by logical id, once per create", async () => {
		const asked: string[] = [];
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID, {
			resolveStorageBoxPassword: async (logicalId) => {
				asked.push(logicalId);
				return STORAGE_BOX_PASSWORD;
			},
		});
		await resolver.reconcile(storageBoxRequest(), fake.transport);
		// The second pass finds the box and must not reach for the secret at all.
		await resolver.reconcile(storageBoxRequest(), fake.transport);
		expect(asked).toEqual(["backups"]);
	});

	/**
	 * `desired` reaches the event log, so core refuses credential-shaped keys in
	 * it outright — `password` and `passwordRef` alike. Asserting the request
	 * never parses is stronger than asserting the resolver declines to use it:
	 * material cannot reach the resolver to be declined.
	 */
	it("cannot even express a password in desired, ref or not", () => {
		expect(() => storageBoxRequest({ password: "hunter2" })).toThrow(
			/credential/i,
		);
		expect(() =>
			storageBoxRequest({ passwordRef: "owner://SOMETHING" }),
		).toThrow(/credential/i);
	});

	it("refuses to create when the host wired no password custody", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID, {
			resolveStorageBoxPassword: undefined,
		});
		expect(
			await codeOf(() =>
				resolver.reconcile(storageBoxRequest(), fake.transport),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
		expect(fake.calls.filter((call) => call.method === "POST")).toHaveLength(0);
	});

	/**
	 * A registry is a catalog. Building one to reconcile a Cloud Server must not
	 * fail for want of a Storage Box password that will never be sent.
	 */
	it("builds a registry without a password custody, and still resolves servers", () => {
		const registry = hetznerResolverRegistry(
			options({ resolveStorageBoxPassword: undefined }),
		);
		expect(registry.get(HETZNER_STORAGE_BOX_PRODUCT_ID)?.productId).toBe(
			HETZNER_STORAGE_BOX_PRODUCT_ID,
		);
		expect(registry.get(HETZNER_CLOUD_SERVER_PRODUCT_ID)?.productId).toBe(
			HETZNER_CLOUD_SERVER_PRODUCT_ID,
		);
	});

	it("upgrades the type in place rather than replacing the box", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		await resolver.reconcile(storageBoxRequest(), fake.transport);
		const grown = parseResolveOutcome(
			await resolver.reconcile(
				storageBoxRequest({ storageBoxType: "bx21" }),
				fake.transport,
			),
		);
		expect(grown.action).toBe("update");
		expect(grown.outputs.storageBoxType).toBe("bx21");
		expect(fake.countOf("POST", STORAGE_BOX_PATH)).toBe(1);
		expect(
			fake.calls.some((call) => call.path.endsWith("/actions/change_type")),
		).toBe(true);
	});

	it("treats an already-absent box as a successful delete", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		await expect(
			resolver.delete(storageBoxRequest(), fake.transport),
		).resolves.toBeUndefined();
		expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(
			0,
		);
	});

	it("deletes a box it created, and reads back absent afterwards", async () => {
		const fake = replayed(HETZNER_API_PACT, STORAGE_BOX);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		await resolver.reconcile(storageBoxRequest(), fake.transport);
		await resolver.delete(storageBoxRequest(), fake.transport);
		expect(
			await resolver.read(storageBoxRequest(), fake.transport),
		).toBeUndefined();
	});

	it("says so when the box is not mountable yet", async () => {
		const fake = replayed(
			HETZNER_API_PACT,
			steady({ [BOX_LIST]: "storage box backups is still initializing" }),
		);
		const resolver = resolverFor(HETZNER_STORAGE_BOX_PRODUCT_ID);
		const observed = await resolver.read(storageBoxRequest(), fake.transport);
		if (observed === undefined) {
			throw new Error("expected a storage box read outcome");
		}
		const outcome = parseResolveOutcome(observed);
		expect(outcome.diagnostics.join(" ")).toContain("initializing");
	});
});

describe("the registry covers exactly the products that can converge", () => {
	it("registers a resolver for every resolved product id", () => {
		const registry = hetznerResolverRegistry(options());
		for (const productId of HETZNER_RESOLVED_PRODUCT_IDS) {
			expect(registry.get(productId)?.productId).toBe(productId);
		}
	});

	/**
	 * Every catalogued product converges. The list stays exported and stays
	 * asserted: a product added to `slots.ts` without a resolver has to appear
	 * here, which is what makes the next gap a review decision rather than an
	 * uncounted one.
	 */
	it("leaves no catalogued product without a resolver", () => {
		const registry = hetznerResolverRegistry(options());
		for (const productId of HETZNER_UNRESOLVED_PRODUCT_IDS) {
			expect(registry.get(productId)).toBeUndefined();
		}
		expect(HETZNER_UNRESOLVED_PRODUCT_IDS).toEqual([]);
	});

	/**
	 * Storage Boxes used to be here with a Robot-API excuse. They are on the
	 * unified host with the same bearer-token scheme as the Cloud API, so the
	 * excuse was wrong, not the catalog.
	 */
	it("resolves the Storage Box that used to be excluded", () => {
		expect(HETZNER_RESOLVED_PRODUCT_IDS).toContain(
			HETZNER_STORAGE_BOX_PRODUCT_ID,
		);
		expect(
			hetznerResolverRegistry(options()).get(HETZNER_STORAGE_BOX_PRODUCT_ID)
				?.productId,
		).toBe(HETZNER_STORAGE_BOX_PRODUCT_ID);
	});

	it("names the credential the excluded surface would need", () => {
		expect(HETZNER_EXCLUDED_SURFACES.robot.credential).toContain("password");
	});

	it("accounts for every catalogued product exactly once", () => {
		const catalogued = new Set(
			Object.values(HETZNER_DEFAULT_BINDINGS)
				.flatMap((entries) => [...(entries ?? [])])
				.map((entry) => entry.productId)
				.filter((id): id is string => isJsonString(id)),
		);
		const accounted = [
			...HETZNER_RESOLVED_PRODUCT_IDS,
			...HETZNER_UNRESOLVED_PRODUCT_IDS,
		].sort();
		expect(accounted).toEqual([...catalogued].sort());
		expect(new Set(accounted).size).toBe(accounted.length);
	});

	it("lists resolvers in id order and stamps the provider target", () => {
		const resolvers = hetznerResolvers(options());
		const ids = resolvers.map((entry) => entry.productId);
		expect(ids).toEqual(ids.toSorted());
		for (const resolver of resolvers) {
			expect(resolver.providerId).toBe("hetzner");
		}
	});
});

describe("cloud servers converge", () => {
	it("creates a server that is absent, then makes no second create", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const resolver = resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(SERVER_REQUEST), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(request(SERVER_REQUEST), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.action).toBe("adopt");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("POST", SERVERS)).toBe(1);
	});

	it("matches the reconcile-twice interaction the pact records", async () => {
		const interaction = pact.interactions.find(
			(entry: { description: string }) =>
				entry.description ===
				"reconcile a cloud server twice: one create call, one stable physicalId",
		);
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const resolver = resolverFor(interaction.request.body.productId);
		const first = checked(
			await resolver.reconcile(
				request({
					slot: "web",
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
					slot: "web",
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
		expect(fake.countOf("POST", SERVERS)).toBe(
			interaction.response.body.createCalls,
		);
		expect(second.action).toBe(interaction.response.body.reconcileTwiceAction);
	});

	it("publishes the action id and says it did not wait on it", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const outcome = checked(
			await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request(SERVER_REQUEST),
				fake.transport,
			),
		);
		expect(outcome.outputs.actionId).toBe(900);
		expect(outcome.diagnostics.join(" ")).toContain("accepted, not confirmed");
		expect(outcome.outputs.ipv4).toBe("203.0.113.42");
	});

	it("refuses to invent a location, because Hetzner's span jurisdictions", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const message = await messageOf(() =>
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request({
					...SERVER_REQUEST,
					desired: { serverType: "cx22", image: "ubuntu-24.04" },
				}),
				fake.transport,
			),
		);
		expect(message).toContain("residency");
		expect(fake.countOf("POST", SERVERS)).toBe(0);
	});

	it("refuses to invent a server type", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const code = await codeOf(() =>
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request({
					...SERVER_REQUEST,
					desired: { location: "fsn1", image: "ubuntu-24.04" },
				}),
				fake.transport,
			),
		);
		expect(code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("reports a type drift rather than powering off a running machine", async () => {
		const fake = replayed(HETZNER_API_PACT, startingAt(SERVER, "running"));
		const outcome = checked(
			await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request({
					...SERVER_REQUEST,
					desired: {
						location: "fsn1",
						serverType: "cx32",
						image: "ubuntu-24.04",
					},
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("adopt");
		expect(outcome.diagnostics.join(" ")).toContain("power-off");
	});

	it("reports an immutable location drift instead of destroying the machine", async () => {
		const fake = replayed(
			HETZNER_API_PACT,
			steady({ [SERVER_LIST]: "server api-1 is running in ash" }),
		);
		const observed = await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).read(
			request(SERVER_REQUEST),
			fake.transport,
		);
		if (observed === undefined) {
			throw new Error("expected a cloud server read outcome");
		}
		const outcome = checked(observed);
		expect(outcome.action).not.toBe("replace");
		expect(outcome.diagnostics.join(" ")).toContain("cannot be moved");
	});

	it("deletes what exists and treats already-gone as success", async () => {
		const fake = replayed(HETZNER_API_PACT, startingAt(SERVER, "running"));
		const resolver = resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID);
		await resolver.delete(request(SERVER_REQUEST), fake.transport);
		await expect(
			resolver.delete(request(SERVER_REQUEST), fake.transport),
		).resolves.toBeUndefined();
		expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(
			1,
		);
	});

	it("read answers undefined for a server that is not there", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		await expect(
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).read(
				request(SERVER_REQUEST),
				fake.transport,
			),
		).resolves.toBeUndefined();
	});

	it("asks the API for the exact name rather than scanning pages", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).read(
			request(SERVER_REQUEST),
			fake.transport,
		);
		expect(fake.calls).toHaveLength(1);
		const listed = fake.calls[0];
		if (listed === undefined) {
			throw new Error("expected a list call");
		}
		expect(nameFilter(listed)).toBe("api-1");
	});

	it("still reads the location from a server listed under a data center", async () => {
		const fake = undocumented(
			json(200, {
				servers: [
					{
						id: 42,
						name: "api-1",
						status: "running",
						datacenter: { location: { name: "ash" } },
						labels: { "hobo-owner": "b".repeat(40) },
					},
				],
			}),
		);
		const outcome = await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).read(
			request(SERVER_REQUEST),
			fake.transport,
		);
		expect(outcome?.outputs.location).toBe("ash");
		expect(outcome?.diagnostics.join(" ")).toContain("cannot be moved");
	});

	it("refuses when the exact filter somehow matches twice", async () => {
		const twin = {
			id: 42,
			name: "api-1",
			status: "running",
			server_type: { name: "cx22" },
			location: { name: "fsn1" },
			public_net: { ipv4: { ip: "203.0.113.42" } },
		};
		const fake = undocumented(
			json(200, { servers: [twin, { ...twin, id: 43 }] }),
		);
		const message = await messageOf(() =>
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request(SERVER_REQUEST),
				fake.transport,
			),
		);
		expect(message).toContain("matched 2 records");
		expect(fake.countOf("POST", SERVERS)).toBe(0);
	});
});

describe("load balancers", () => {
	const lbRequest = {
		slot: "api",
		productId: HETZNER_LOAD_BALANCER_PRODUCT_ID,
		logicalId: "public-lb",
		desired: { location: "fsn1", loadBalancerType: "lb11" },
	} as const;

	it("creates once and adopts thereafter", async () => {
		const fake = replayed(HETZNER_API_PACT, LOAD_BALANCER);
		const resolver = resolverFor(HETZNER_LOAD_BALANCER_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(lbRequest), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(request(lbRequest), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("POST", LOAD_BALANCERS)).toBe(1);
		expect(first.outputs.ipv4).toBe("203.0.113.80");
	});

	/**
	 * The algorithm has its own action endpoint; Hetzner's top-level PUT only
	 * changes name and labels, so sending it there would silently do nothing.
	 */
	it("changes the algorithm through its action endpoint, not the PUT", async () => {
		const fake = replayed(
			HETZNER_API_PACT,
			startingAt(LOAD_BALANCER, "roundRobin"),
		);
		const outcome = checked(
			await resolverFor(HETZNER_LOAD_BALANCER_PRODUCT_ID).reconcile(
				request({
					...lbRequest,
					desired: {
						location: "fsn1",
						loadBalancerType: "lb11",
						algorithm: "least_connections",
					},
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("update");
		expect(outcome.outputs.algorithm).toBe("least_connections");
		expect(fake.calls.some((call) => call.method === "PUT")).toBe(false);
		expect(
			fake.calls.some((call) =>
				call.path.endsWith("/actions/change_algorithm"),
			),
		).toBe(true);
	});
});

describe("volumes", () => {
	const volumeRequest = {
		slot: "bucket",
		productId: HETZNER_VOLUME_PRODUCT_ID,
		logicalId: "data-1",
		desired: { location: "fsn1", sizeGb: 10 },
	} as const;

	it("creates once and adopts thereafter", async () => {
		const fake = replayed(HETZNER_API_PACT, VOLUME);
		const resolver = resolverFor(HETZNER_VOLUME_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(volumeRequest), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(request(volumeRequest), fake.transport),
		);
		expect(first.action).toBe("create");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("POST", VOLUMES)).toBe(1);
	});

	it("refuses to invent a size", async () => {
		const fake = replayed(HETZNER_API_PACT, VOLUME);
		const code = await codeOf(() =>
			resolverFor(HETZNER_VOLUME_PRODUCT_ID).reconcile(
				request({ ...volumeRequest, desired: { location: "fsn1" } }),
				fake.transport,
			),
		);
		expect(code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("grows a volume and says the filesystem still needs extending", async () => {
		const fake = replayed(HETZNER_API_PACT, startingAt(VOLUME, "small"));
		const outcome = checked(
			await resolverFor(HETZNER_VOLUME_PRODUCT_ID).reconcile(
				request({
					...volumeRequest,
					desired: { location: "fsn1", sizeGb: 50 },
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("update");
		expect(outcome.outputs.sizeGb).toBe(50);
		expect(outcome.diagnostics.join(" ")).toContain("filesystem extended");
	});

	it("reports a shrink as drift rather than replacing the volume", async () => {
		const fake = replayed(HETZNER_API_PACT, startingAt(VOLUME, "large"));
		const outcome = checked(
			await resolverFor(HETZNER_VOLUME_PRODUCT_ID).reconcile(
				request({
					...volumeRequest,
					desired: { location: "fsn1", sizeGb: 10 },
				}),
				fake.transport,
			),
		);
		expect(outcome.action).toBe("adopt");
		expect(outcome.diagnostics.join(" ")).toContain("only grow");
		expect(
			fake.calls.some((call) => call.path.endsWith("/actions/resize")),
		).toBe(false);
	});
});

describe("credentials are locators and never leak", () => {
	it("sends the token in exactly one place: the authorization header", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const outcome = checked(
			await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request(SERVER_REQUEST),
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
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const code = await codeOf(() =>
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				parseResolveRequest({
					ref: {
						slot: "web",
						productId: HETZNER_CLOUD_SERVER_PRODUCT_ID,
						logicalId: "api-1",
					},
					desired: SERVER_REQUEST.desired,
					credentialRef: "a".repeat(64),
				}),
				fake.transport,
			),
		);
		expect(code).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses when the host resolves the locator to nothing", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		const code = await codeOf(() =>
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID, {
				resolveCredential: async () => "",
			}).reconcile(request(SERVER_REQUEST), fake.transport),
		);
		expect(code).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("redacts token-shaped text out of provider error messages", async () => {
		const fake = replayed(
			HETZNER_API_PACT,
			steady({
				[SERVER_LIST]:
					"listing servers is rejected with a token-shaped message",
			}),
		);
		const message = await messageOf(() =>
			resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
				request(SERVER_REQUEST),
				fake.transport,
			),
		);
		expect(message).not.toContain(LEAKED_TOKEN);
		expect(message).toContain("[redacted]");
	});

	it("redactHetznerText truncates as well as scrubs", () => {
		expect(redactHetznerText(LEAKED_TOKEN)).toBe("[redacted]");
		const chatty = "x ".repeat(25);
		expect(redactHetznerText(chatty, 10)).toBe(`${chatty.slice(0, 10)}…`);
	});
});

describe("the transport guard bounds where a token can be sent", () => {
	it("refuses a host that is not api.hetzner.cloud", async () => {
		const guarded = guardedHetznerTransport(async () => json(200, {}));
		await expect(
			guarded({
				method: "GET",
				url: "https://api.hetzner.example/v1/servers",
				headers: {},
			}),
		).rejects.toThrow();
	});

	it("refuses the Object Storage host the excluded-surface list names", async () => {
		const guarded = guardedHetznerTransport(async () => json(200, {}));
		await expect(
			guarded({
				method: "GET",
				url: "https://fsn1.your-objectstorage.com/v1/bucket",
				headers: {},
			}),
		).rejects.toThrow();
	});

	it("keeps every real call on the allowlisted host", async () => {
		const fake = replayed(HETZNER_API_PACT, SERVER);
		await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
			request(SERVER_REQUEST),
			fake.transport,
		);
		for (const call of fake.calls) {
			expect(call.host).toBe(HETZNER_API_HOST);
			expect(call.path.startsWith("/v1/")).toBe(true);
		}
	});
});

describe("Object Storage is S3, on its own host with its own credential", () => {
	const BUCKET = "/hobo-assets";

	const BUCKET_DELETE = `DELETE ${BUCKET}`;
	const BUCKET_LIFECYCLE = lifecycle(
		"absent",
		{
			absent: { [`HEAD ${BUCKET}`]: "bucket hobo-assets is absent" },
			present: { [`HEAD ${BUCKET}`]: "bucket hobo-assets exists" },
		},
		{ [`PUT ${BUCKET}`]: "present" },
	);

	const bucketRequest = {
		slot: "bucket",
		productId: HETZNER_OBJECT_STORAGE_PRODUCT_ID,
		logicalId: "hobo-assets",
		desired: { location: "fsn1" },
	} as const;

	it("creates a bucket that is absent, then makes no second create", async () => {
		const fake = replayed(OBJECT_STORAGE_PACT, BUCKET_LIFECYCLE);
		const resolver = resolverFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID);
		const first = checked(
			await resolver.reconcile(request(bucketRequest), fake.transport),
		);
		const second = checked(
			await resolver.reconcile(
				request({ ...bucketRequest, physicalId: first.physicalId }),
				fake.transport,
			),
		);
		expect(first.action).toBe("create");
		expect(second.action).toBe("noop");
		expect(second.physicalId).toBe(first.physicalId);
		expect(fake.countOf("PUT", BUCKET)).toBe(1);
	});

	/**
	 * The load-bearing separation: the S3 surface gets a SigV4 signature from
	 * its own key pair, and the project API token appears nowhere on this path.
	 */
	it("signs with SigV4 and never sends the project token", async () => {
		const fake = replayed(OBJECT_STORAGE_PACT, BUCKET_LIFECYCLE);
		await resolverFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID).reconcile(
			request(bucketRequest),
			fake.transport,
		);
		expect(fake.calls.length).toBeGreaterThan(0);
		for (const call of fake.calls) {
			expect(call.host).toBe("fsn1.your-objectstorage.com");
			const auth = call.headers.authorization ?? "";
			expect(auth).toContain("AWS4-HMAC-SHA256");
			expect(auth).toContain(OBJECT_STORAGE_KEYS.accessKeyId);
			expect(auth).not.toContain(TOKEN);
			expect(auth).not.toContain(OBJECT_STORAGE_KEYS.secretAccessKey);
		}
	});

	it("is byte-stable, because the signing clock is injected", async () => {
		const run = async () => {
			const fake = replayed(OBJECT_STORAGE_PACT, BUCKET_LIFECYCLE);
			await resolverFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID).reconcile(
				request(bucketRequest),
				fake.transport,
			);
			return fake.calls.map((call) => call.headers.authorization);
		};
		expect(await run()).toEqual(await run());
	});

	/**
	 * The prerequisites are demanded on use, not on build: a registry is a
	 * catalog, and constructing one to reconcile a Cloud Server must not fail
	 * for want of an S3 key pair that will never be sent.
	 */
	it("refuses on first use, not at build, when prerequisites are missing", async () => {
		const registry = hetznerResolverRegistry({
			resolveCredential: async () => TOKEN,
		});
		expect(registry.get(HETZNER_CLOUD_SERVER_PRODUCT_ID)).toBeDefined();

		const fake = replayed(OBJECT_STORAGE_PACT, BUCKET_LIFECYCLE);
		const objectStorage = registry.get(HETZNER_OBJECT_STORAGE_PRODUCT_ID);
		if (objectStorage === undefined) {
			throw new Error("expected an object storage resolver");
		}
		const message = await messageOf(() =>
			objectStorage.reconcile(request(bucketRequest), fake.transport),
		);
		expect(message).toContain("nowMs");
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses to empty a bucket to make a delete succeed", async () => {
		const fake = replayed(
			OBJECT_STORAGE_PACT,
			steady({
				[`HEAD ${BUCKET}`]: "bucket hobo-assets exists",
				[BUCKET_DELETE]: "delete bucket hobo-assets while it holds objects",
			}),
		);
		const message = await messageOf(() =>
			resolverFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID).delete(
				request({ ...bucketRequest, physicalId: "fsn1/hobo-assets" }),
				fake.transport,
			),
		);
		expect(message).toContain("unbounded data loss");
	});

	it("refuses an Object Storage location the guard does not name", async () => {
		const guarded = guardedObjectStorageTransport(
			async () => ({ status: 200, headers: {}, body: "" }),
			"fsn1",
		);
		await expect(
			guarded({
				method: "HEAD",
				url: "https://hel1.your-objectstorage.com/hobo-assets",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 1024,
			}),
		).rejects.toThrow();
	});
});

describe("the Hetzner resolver pacts", () => {
	it("report a request they do not declare", async () => {
		const unchecked = pactBackedTransport(HETZNER_API_PACT, {
			lifecycle: SERVER,
		});
		await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID, {
			resolveCredential: async () => "anotherhetznerprojecttoken0123456789abcd",
		}).read(request(SERVER_REQUEST), unchecked.transport);
		await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
			request({
				...SERVER_REQUEST,
				desired: {
					location: "fsn1",
					serverType: "cx32",
					image: "ubuntu-24.04",
				},
			}),
			unchecked.transport,
		);
		expect(
			unchecked.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch", "body-mismatch"]);
	});
});
