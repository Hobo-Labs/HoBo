/**
 * DigitalOcean resolver edges — the shared plumbing every product sits on.
 *
 * The per-product tests next door drive the happy shapes. This file drives the
 * wrapper: credentials, the listing budget, name ambiguity, body parsing,
 * provider refusals, and the adopt/noop distinction. Those live in one place
 * and every one of the fourteen resolvers inherits them, so a defect here is a
 * defect fourteen times over — and each of these paths runs only when something
 * has already gone wrong, which is when nobody is watching.
 *
 * Three properties carry most of the weight:
 *
 * **A pasted token must never survive as a locator.** `credentialRef` is
 * written into the event log verbatim. Accepting a token there leaks it before
 * the first request goes out, and every request still succeeds — which is what
 * makes the leak invisible without an explicit shape check.
 *
 * **An exhausted page budget is not "absent".** DigitalOcean does not enforce
 * name uniqueness on Droplets or Load Balancers, and its collections page. If
 * the lookup concluded "not found" after running out of pages, reconcile would
 * create a duplicate of a resource sitting on the page nobody read. So the
 * budget running out is a refusal, and so is a name matching twice.
 *
 * **An unknown outcome is refused, never assumed.** A body this code cannot
 * parse leaves the effect of the call unknown. Guessing either way is worse
 * than a typed refusal.
 */

import type {
	HttpTransport,
	ResolveRequest,
	ResourceResolver,
	TransportResponse,
} from "@hobo/core";
import { parseResolveRequest, ResolverError } from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_MAX_LIST_PAGES,
	DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	DIGITALOCEAN_FIREWALL_PRODUCT_ID,
	DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
	DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
	DIGITALOCEAN_NETWORK_PRODUCT_IDS,
	DIGITALOCEAN_SPACES_PRODUCT_ID,
	DIGITALOCEAN_VPC_PRODUCT_ID,
	type DigitalOceanResolverOptions,
	digitaloceanResolverRegistry,
	redactDigitalOceanText,
} from "../src/index.js";
import {
	assertWorldsHonouredThePact,
	DIGITALOCEAN_PACT_TOKEN,
	DIGITALOCEAN_SPACES_PACT,
	digitaloceanWorld,
} from "./support/pact-world.js";

type Rec = JsonObject;

const CREDENTIAL_REF = "owner://DIGITALOCEAN_TOKEN";
const TOKEN = DIGITALOCEAN_PACT_TOKEN;
const NOW_MS = Date.parse("2026-08-19T12:00:00.000Z");
const SPACES_KEYS = Object.freeze({
	accessKeyId: "FAKEDOSPACESACCESSKEY",
	secretAccessKey: "fake-spaces-secret-key-0123456789abcdef",
});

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

const OWNER = `sha256:${"b".repeat(64)}`;

interface RequestInput {
	readonly productId: string;
	readonly logicalId?: string;
	readonly imports?: string[];
	readonly physicalId?: string;
	readonly desired?: Rec;
	readonly credentialRef?: string;
}

function observation(input: RequestInput): ResolveRequest {
	return parseResolveRequest({
		ref: {
			slot: "data",
			productId: input.productId,
			logicalId: input.logicalId ?? "thing",
			...(input.physicalId !== undefined
				? { physicalId: input.physicalId }
				: undefined),
		},
		desired: input.desired ?? {},
		...(input.imports && { imports: input.imports }),
		credentialRef: input.credentialRef ?? CREDENTIAL_REF,
	});
}

function request(input: RequestInput): ResolveRequest {
	return parseResolveRequest({ ...observation(input), owner: OWNER });
}

afterEach(assertWorldsHonouredThePact);

function pact(state: string): HttpTransport {
	return digitaloceanWorld(state).transport;
}

function answeredWith(
	state: string,
	change: (recorded: TransportResponse) => TransportResponse,
): HttpTransport {
	const replayed = digitaloceanWorld(state).transport;
	return async (sent) => change(await replayed(sent));
}

function withBody(state: string, payload: JsonValue): HttpTransport {
	return answeredWith(state, (recorded) => ({
		...recorded,
		body: JSON.stringify(payload),
	}));
}

function withRaw(state: string, status: number, body: string): HttpTransport {
	return answeredWith(state, () => ({ status, headers: {}, body }));
}

const COLLECTION_NOUNS: ReadonlyMap<string, string> = new Map([
	["droplets", "droplets"],
	["databases", "databases"],
	["load_balancers", "load balancers"],
	["volumes", "volumes"],
	["kubernetes_clusters", "kubernetes clusters"],
	["vpcs", "vpcs"],
	["firewalls", "firewalls"],
]);

function collectionNoun(listKey: string): string {
	const noun = COLLECTION_NOUNS.get(listKey);
	if (noun === undefined) throw new Error(`no pact state names ${listKey}`);
	return noun;
}

async function codeOf<T>(run: () => Promise<T>): Promise<string> {
	try {
		await run();
	} catch (error) {
		return error instanceof ResolverError ? error.code : "NO_CODE";
	}
	return "NO_ERROR_THROWN";
}

async function messageOf<T>(run: () => Promise<T>): Promise<string> {
	try {
		await run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "NO_ERROR_THROWN";
}

/** A Droplet read against a canned transport — the shortest path to the wrapper. */
function readDroplet(
	transport: HttpTransport,
	overrides: Partial<DigitalOceanResolverOptions> = {},
	input: Partial<Parameters<typeof request>[0]> = {},
) {
	return resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID, overrides).read(
		request({ productId: DIGITALOCEAN_DROPLET_PRODUCT_ID, ...input }),
		transport,
	);
}

// ---------------------------------------------------------------------------

describe("redaction", () => {
	it("scrubs anything token-shaped", () => {
		expect(redactDigitalOceanText(`bearer ${TOKEN} rejected`)).not.toContain(
			TOKEN,
		);
	});

	it("leaves short words alone", () => {
		// Redacting ordinary prose makes provider errors unreadable, and an
		// unreadable error gets ignored rather than acted on.
		expect(redactDigitalOceanText("droplet is off")).toBe("droplet is off");
	});

	it("truncates long text with an ellipsis", () => {
		// Provider text lands in diagnostics an operator reads in a terminal; a
		// multi-kilobyte echo of a request body would bury the real failure.
		const scrubbed = redactDigitalOceanText("ab cd ".repeat(200), 100);
		expect(scrubbed).toHaveLength(101);
		expect(scrubbed.endsWith("…")).toBe(true);
	});

	it("does not append an ellipsis to text that fits", () => {
		expect(redactDigitalOceanText("short", 100).endsWith("…")).toBe(false);
	});
});

describe("the credential boundary", () => {
	it("refuses an empty credentialRef", async () => {
		expect(
			await codeOf(() =>
				readDroplet(
					pact("droplets absent"),
					{},
					{
						credentialRef: "   ",
					},
				),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("refuses a credentialRef that is really a token", async () => {
		// The one that matters most: a pasted token in this field has already
		// leaked into the event log, and everything downstream would still work.
		expect(
			await codeOf(() =>
				readDroplet(
					pact("droplets absent"),
					{},
					{
						credentialRef: TOKEN,
					},
				),
			),
		).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
	});

	it("refuses a ref that is not a locator", async () => {
		expect(
			await codeOf(() =>
				readDroplet(
					pact("droplets absent"),
					{},
					{
						credentialRef: "my-token",
					},
				),
			),
		).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
	});

	it("never echoes a rejected ref that contains material", async () => {
		// A token pasted into the field with a stray word in front of it is still
		// a token, and an error message is one of the most widely-copied strings
		// in an incident.
		const message = await messageOf(() =>
			readDroplet(
				pact("droplets absent"),
				{},
				{
					credentialRef: `oops ${TOKEN}`,
				},
			),
		);
		expect(message).not.toContain(TOKEN);
	});

	it("refuses when the host's resolver throws", async () => {
		expect(
			await codeOf(() =>
				readDroplet(pact("droplets absent"), {
					resolveCredential: async () => {
						throw new Error("vault is sealed");
					},
				}),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("quotes the host's reason so the operator can fix it", async () => {
		expect(
			await messageOf(() =>
				readDroplet(pact("droplets absent"), {
					resolveCredential: async () => {
						throw new Error("vault is sealed");
					},
				}),
			),
		).toContain("vault is sealed");
	});

	it("survives a host that throws a non-Error", async () => {
		// A rejected promise carrying a string is legal and happens in the wild.
		expect(
			await codeOf(() =>
				readDroplet(pact("droplets absent"), {
					resolveCredential: async () => {
						throw "sealed";
					},
				}),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("refuses when the host resolves the ref to nothing", async () => {
		// Carrying on unauthenticated surfaces at DigitalOcean as a 401 about
		// permissions, which sends the operator to look at their team's API tokens
		// when the real problem is a reference nobody registered.
		expect(
			await codeOf(() =>
				readDroplet(pact("droplets absent"), {
					resolveCredential: async () => "  ",
				}),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("refuses to build resolvers with no resolveCredential at all", () => {
		expect(() =>
			digitaloceanResolverRegistry({
				// SAFETY: deliberately violate the injected port to verify runtime rejection.
				resolveCredential: undefined as never,
			}),
		).toThrow(/never reads an environment variable/u);
	});
});

describe("the listing budget", () => {
	it("defaults to a bounded number of pages", () => {
		// The point is that there *is* a bound. An unbounded listing is an
		// unbounded deploy.
		expect(DEFAULT_MAX_LIST_PAGES).toBeGreaterThan(0);
	});

	it.each([0, -1, 501, 1.5, Number.NaN])(
		"refuses maxListPages of %s",
		(pages) => {
			expect(() =>
				digitaloceanResolverRegistry(options({ maxListPages: pages })),
			).toThrow(/bounded maxListPages/u);
		},
	);

	it("accepts a budget at the bottom of the range", () => {
		expect(() =>
			digitaloceanResolverRegistry(options({ maxListPages: 1 })),
		).not.toThrow();
	});

	it("accepts a budget at the top of the range", () => {
		expect(() =>
			digitaloceanResolverRegistry(options({ maxListPages: 500 })),
		).not.toThrow();
	});

	it("refuses rather than concluding absent from an exhausted budget", async () => {
		// This is the failure that would silently create a duplicate: every page
		// is full, the name is on none of them, and the budget runs out. Reporting
		// "not found" here means the next step is a create.
		expect(
			await codeOf(() =>
				readDroplet(pact("droplets fill the first page"), { maxListPages: 1 }),
			),
		).toBe("RESOLVER_PROVIDER_REJECTED");
	});

	it("says how much it read and offers the way out", async () => {
		const message = await messageOf(() =>
			readDroplet(pact("droplets fill the first page"), { maxListPages: 1 }),
		);
		expect(message).toContain("read 1 pages");
		expect(message).toContain("raise maxListPages");
	});

	it("stops at a short page rather than spending the whole budget", async () => {
		// A short page is the end of the collection. Paging past it would burn
		// the rate limit on requests that can only return nothing.
		const replay = digitaloceanWorld("droplets absent");
		const outcome = await readDroplet(replay.transport, { maxListPages: 20 });
		expect(replay.calls).toHaveLength(1);
		expect(outcome).toBeUndefined();
	});

	it("finds a match on a later page", async () => {
		// The budget exists so that paging works, not so that it is avoided.
		const outcome = await readDroplet(pact("droplets fill the first page"), {
			maxListPages: 20,
		});
		expect(outcome?.physicalId).toBe("201");
	});
});

describe("name ambiguity", () => {
	it("refuses when two records share the name", async () => {
		// DigitalOcean does not enforce name uniqueness here. Picking the first
		// would make `physicalId` depend on listing order, which is how a
		// reconcile starts silently managing somebody else's resource.
		expect(
			await codeOf(() => readDroplet(pact("droplets hold two named thing"))),
		).toBe("RESOLVER_PROVIDER_REJECTED");
	});

	it("offers renaming or a physical id as the way out", async () => {
		expect(
			await messageOf(() => readDroplet(pact("droplets hold two named thing"))),
		).toContain("rename the duplicates or pass ref.physicalId");
	});

	it("refuses ambiguity found across two pages, not just within one", async () => {
		// Matches accumulate across pages; a check that only looked within a page
		// would miss the duplicate that straddles a page boundary.
		expect(
			await codeOf(() =>
				readDroplet(
					pact("droplets fill the first page"),
					{ maxListPages: 20 },
					{ logicalId: "api" },
				),
			),
		).toBe("RESOLVER_PROVIDER_REJECTED");
	});

	it("refuses malformed entries rather than turning them into absence", async () => {
		await expect(
			readDroplet(
				withBody("droplets absent", { droplets: [null, "thing", 7] }),
			),
		).rejects.toThrow(/incomplete collection/u);
	});

	it("ignores a record whose name does not match", async () => {
		const outcome = await readDroplet(pact("droplets hold thing-2"));
		expect(outcome).toBeUndefined();
	});
});

describe("reading the body", () => {
	it("refuses a page with no list array", async () => {
		// Concluding "absent" from a body this code cannot search would make the
		// next step a create — duplicating a resource that already exists.
		expect(
			await codeOf(() =>
				readDroplet(withBody("droplets absent", { unexpected: "shape" })),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("says a create would risk a duplicate", async () => {
		expect(
			await messageOf(() =>
				readDroplet(withBody("droplets absent", { unexpected: "shape" })),
			),
		).toContain("risk duplicating an existing resource");
	});

	it("refuses a success body that is not JSON", async () => {
		// An HTML error page from a proxy is the usual source.
		expect(
			await codeOf(() =>
				readDroplet(withRaw("droplets absent", 200, "<html>bad gateway")),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("says the outcome is unknown rather than guessing", async () => {
		expect(
			await messageOf(() =>
				readDroplet(withRaw("droplets absent", 200, "<html>bad gateway")),
			),
		).toContain("refused rather than assumed");
	});

	it("refuses JSON that is not an object", async () => {
		expect(
			await codeOf(() =>
				readDroplet(withRaw("droplets absent", 200, "[1,2,3]")),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("refuses a record with no usable id", async () => {
		// An unaddressable resource cannot be deleted or updated later; recording
		// it as managed would strand it.
		expect(
			await codeOf(() =>
				readDroplet(
					withBody("droplets absent", { droplets: [{ name: "thing" }] }),
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("accepts a numeric id, as Droplets carry", async () => {
		const outcome = await readDroplet(pact("droplets hold thing new"));
		expect(outcome?.physicalId).toBe("31");
	});

	it("accepts a string id, as the UUID products carry", async () => {
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).read(
			request({ productId: DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID }),
			pact("volumes hold thing as it is deleted elsewhere"),
		);
		expect(outcome?.physicalId).toBe("7c3e2041-5d6f-4081-acbd-2e3f4a5b6c7d");
	});

	it("refuses a fractional id rather than truncating it", async () => {
		expect(
			await codeOf(() =>
				readDroplet(
					withBody("droplets absent", {
						droplets: [{ id: 1.5, name: "thing" }],
					}),
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});
});

describe("provider refusals", () => {
	it("quotes the provider's id and message", async () => {
		expect(
			await messageOf(() => readDroplet(pact("droplets refuse the token"))),
		).toContain("unauthorized: Unable to authenticate you.");
	});

	it("scrubs an error id long enough to look like a token", async () => {
		// `unprocessable_entity` is twenty-one characters of `[A-Za-z0-9_-]`, so
		// the conservative scrub takes it. That is the intended trade: the pattern
		// cannot tell a long error slug from a token fragment, and erring toward
		// redaction costs a word of context while erring the other way costs a
		// secret. The message body — the part that actually says what is wrong —
		// survives, so the diagnostic stays actionable.
		const message = await messageOf(() =>
			resolverFor(DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID).reconcile(
				request({
					productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
					logicalId: "ledger",
					desired: { region: "nyc3", size: "db-s-1vcpu-1gb" },
				}),
				pact("databases refuse the ledger create"),
			),
		);
		expect(message).toContain("[redacted]:");
		expect(message).toContain("was rejected");
	});

	it("redacts anything token-shaped in the provider's message", async () => {
		// DigitalOcean echoes request context in `message`, and that context has
		// carried token fragments before.
		expect(
			await messageOf(() =>
				readDroplet(
					withBody("droplets refuse the token", {
						id: "unauthorized",
						message: `token ${TOKEN}`,
					}),
				),
			),
		).not.toContain(TOKEN);
	});

	it("says so plainly when the provider sent no detail", async () => {
		expect(
			await messageOf(() =>
				readDroplet(withBody("droplets fail on the server", {})),
			),
		).toContain("no error detail was returned");
	});

	it("falls back to a redacted snippet when the error body is not JSON", async () => {
		// A proxy's plain-text page still tells the operator something; discarding
		// it would leave them with only a status code.
		expect(
			await messageOf(() =>
				readDroplet(
					withRaw("droplets fail on the server", 502, "upstream connect error"),
				),
			),
		).toContain("upstream connect error");
	});

	it("still names the status when the error body is empty", async () => {
		expect(
			await messageOf(() =>
				readDroplet(withRaw("droplets fail on the server", 503, "")),
			),
		).toContain("status 503");
	});

	it("carries the typed code, not just a message", async () => {
		// The lane branches on the code; a stringly-typed failure would collapse
		// "provider said no" into "something went wrong".
		expect(
			await codeOf(() => readDroplet(pact("droplets fail on the server"))),
		).toBe("RESOLVER_PROVIDER_REJECTED");
	});

	it("names the documented rate limit", async () => {
		expect(
			await messageOf(() => readDroplet(pact("droplets are rate limited"))),
		).toContain("API rate limit exceeded.");
	});
});

describe("naming and placement", () => {
	it("prefers desired.name over the logical id", async () => {
		// The name is what makes reconcile convergent; a logical id that shadowed
		// an explicit name would search for the wrong resource.
		const outcome = await readDroplet(
			pact("droplets hold edge-1 active"),
			{},
			{ logicalId: "logical", desired: { name: "edge-1" } },
		);
		expect(outcome?.physicalId).toBe("3164445");
	});

	it("refuses a create with no region", async () => {
		// A resource silently created in nyc3 because nobody said otherwise is a
		// residency incident, not a convenience.
		expect(
			await codeOf(() =>
				resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
					request({
						productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
						desired: { size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64" },
					}),
					pact("droplets absent"),
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("accepts location as a synonym for region", async () => {
		// Every other provider in this repo calls it one or the other; refusing
		// the synonym would make a portable manifest un-portable for no gain.
		const outcome = await resolverFor(
			DIGITALOCEAN_DROPLET_PRODUCT_ID,
		).reconcile(
			request({
				productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
				logicalId: "edge-1",
				desired: {
					size: "s-1vcpu-1gb",
					image: "ubuntu-24-04-x64",
					location: "nyc3",
				},
			}),
			pact("droplets absent"),
		);
		expect(outcome.action).toBe("create");
	});
});

describe("adopt versus noop", () => {
	it("adopts a resource the request did not know about", async () => {
		// Adopting something unmanaged is a fact an operator should see in the
		// audit record, not something folded into "nothing happened".
		const outcome = await readDroplet(
			pact("droplets hold edge-1 active"),
			{},
			{ logicalId: "edge-1" },
		);
		expect(outcome?.action).toBe("adopt");
	});

	it("reports noop when the caller already named the physical id", async () => {
		const outcome = await readDroplet(
			pact("droplet 17 is active"),
			{},
			{ logicalId: "api", physicalId: "17" },
		);
		expect(outcome?.action).toBe("noop");
	});
});

describe("routing", () => {
	it("refuses a request for another product", async () => {
		// Picking a resolver by hand and handing it the wrong request would send a
		// database's desired shape down the Droplet create path.
		expect(
			await codeOf(() =>
				resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).read(
					request({ productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID }),
					pact("droplets absent"),
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("says to route through the registry", async () => {
		expect(
			await messageOf(() =>
				resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).read(
					request({ productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID }),
					pact("droplets absent"),
				),
			),
		).toContain("route the request through the registry");
	});
});

describe("outputs from a sparse record", () => {
	// Every product maps its provider record into outputs by spreading in only
	// the fields that are present. The alternative — always writing the key with
	// `undefined` — is what makes a binding believe it has an address, an
	// endpoint, or a size when the provider sent none, and it fails downstream
	// in the workload rather than here.

	it.each([
		["droplet", DIGITALOCEAN_DROPLET_PRODUCT_ID, "droplets"],
		["database", DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, "databases"],
		["load balancer", DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID, "load_balancers"],
		["volume", DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID, "volumes"],
		[
			"cluster",
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
			"kubernetes_clusters",
		],
	])(
		"withholds readiness for a bare %s record",
		async (_label, productId, listKey) => {
			const outcome = await resolverFor(productId).read(
				observation({ productId }),
				withBody(`${collectionNoun(listKey)} absent`, {
					[listKey]: [{ id: "id-1", name: "thing" }],
				}),
			);
			expect(outcome?.outputs).toEqual({
				name: "thing",
				ready: false,
				operationConfirmed: false,
			});
		},
	);

	it("publishes the droplet's public and private addresses separately", async () => {
		// A binding that reached for "the first v4 address" would hand a workload
		// a private address it cannot be reached on, or a public one it should
		// not be talking to.
		const outcome = await readDroplet(
			pact("droplets hold thing with both addresses"),
		);
		expect(outcome?.outputs).toMatchObject({
			publicIpv4: "203.0.113.7",
			privateIpv4: "10.0.0.2",
			size: "s-1vcpu-1gb",
			region: "nyc3",
		});
	});

	it("omits an address the droplet does not have", async () => {
		// A droplet with no public interface is a legitimate configuration.
		const outcome = await readDroplet(
			pact("droplets hold thing on a private network only"),
		);
		expect(outcome?.outputs).not.toHaveProperty("publicIpv4");
	});

	it("ignores a networks block that is not shaped as expected", async () => {
		const outcome = await readDroplet(
			withBody("droplets absent", {
				droplets: [
					{
						id: 30,
						name: "thing",
						networks: { v4: "nope" },
						tags: [`hobo-owner:${OWNER}`],
					},
				],
			}),
		);
		expect(outcome?.outputs).toEqual({
			name: "thing",
			tags: [`hobo-owner:${OWNER}`],
			ready: false,
			operationConfirmed: false,
		});
	});

	it("publishes the database connection fields a binding needs", async () => {
		const outcome = await resolverFor(
			DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
		).read(
			request({
				productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
				logicalId: "ledger",
			}),
			pact("databases hold the ledger cluster online"),
		);
		expect(outcome?.outputs).toMatchObject({
			host: "ledger.db.ondigitalocean.com",
			port: 25060,
			database: "defaultdb",
			user: "doadmin",
			engine: "pg",
			version: "16",
			status: "online",
		});
	});

	it("publishes the cluster endpoint that hands off to the kubernetes provider", async () => {
		// This resolver allocates the substrate; workload objects are resolved
		// against this apiserver by a different package, and the endpoint is the
		// only handoff between the two.
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).read(
			request({
				productId: DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
				logicalId: "apps-1",
			}),
			pact("kubernetes clusters hold apps-1 running"),
		);
		expect(outcome?.outputs).toMatchObject({
			endpoint:
				"https://bd5f5959-5e1e-4205-a714-a914373942af.k8s.ondigitalocean.com",
			status: "running",
		});
	});
});

describe("drift is reported, not fixed", () => {
	// Region and engine are fixed at creation on every one of these products.
	// "Converging" them would mean destroying a running machine, a cluster, or
	// the data in a database — so the resolver says what is wrong and stops.

	it("reports a droplet that is not yet active", async () => {
		const outcome = await readDroplet(pact("droplets hold thing new"));
		expect(outcome?.diagnostics.join(" ")).toContain("accepted, not confirmed");
	});

	it("reports droplet region drift", async () => {
		const outcome = await readDroplet(
			pact("droplets hold thing new"),
			{},
			{ desired: { region: "sfo3" } },
		);
		expect(outcome?.diagnostics.join(" ")).toContain("cannot be moved");
	});

	it("says nothing when the droplet matches what was asked for", async () => {
		// A diagnostic on a healthy resource trains operators to ignore them.
		const outcome = await readDroplet(
			pact("droplets hold thing with both addresses"),
			{},
			{ desired: { region: "nyc3" } },
		);
		expect(outcome?.diagnostics).toEqual([]);
	});

	it("reports a database cluster that is not yet online", async () => {
		const outcome = await resolverFor(
			DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
		).read(
			request({ productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID }),
			pact("databases hold thing creating"),
		);
		expect(outcome?.diagnostics.join(" ")).toContain("not online");
	});

	it("reports database region drift rather than destroying the data", async () => {
		const outcome = await resolverFor(
			DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
		).read(
			request({
				productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
				logicalId: "ledger",
				desired: { region: "sfo3" },
			}),
			pact("databases hold the ledger cluster in ams3"),
		);
		expect(outcome?.diagnostics.join(" ")).toContain("destroying the data");
	});

	it("refuses to adopt a cluster running the wrong engine as the right product", async () => {
		// The Postgres product and the MySQL product address the same collection.
		// Adopting a MySQL cluster under the Postgres product would hand a
		// workload a connection string to a database that does not speak its
		// protocol, and the engine cannot be changed after creation.
		const outcome = await resolverFor(
			DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
		).read(
			request({ productId: DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID }),
			pact("databases hold thing on mysql"),
		);
		expect(outcome?.diagnostics.join(" ")).toContain("fixed at creation");
	});

	it("reports a load balancer that is not yet active", async () => {
		const outcome = await resolverFor(
			DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
		).read(
			observation({ productId: DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID }),
			pact("load balancers hold thing new"),
		);
		expect(outcome?.diagnostics.join(" ")).toContain("accepted, not confirmed");
	});

	it("publishes the load balancer's address once it has one", async () => {
		const outcome = await resolverFor(
			DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
		).read(
			observation({
				productId: DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
				logicalId: "public-lb",
			}),
			pact("load balancers hold public-lb on round robin"),
		);
		expect(outcome?.outputs).toMatchObject({
			ip: "203.0.113.10",
			algorithm: "round_robin",
			region: "nyc3",
		});
		expect(outcome?.diagnostics).toEqual([]);
	});

	it("reports a volume shrink rather than replacing the volume", async () => {
		// Replacing a volume to make it smaller destroys the data on it.
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				productId: DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
				logicalId: "data-1",
				desired: { sizeGigabytes: 10 },
			}),
			pact("volumes hold data-1 at 100 GB"),
		);
		expect(outcome.diagnostics.join(" ")).toContain("only grow");
	});

	it("refuses a volume create with no size", async () => {
		expect(
			await codeOf(() =>
				resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
					request({
						productId: DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
						desired: { region: "nyc3" },
					}),
					pact("volumes absent"),
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});
});

describe("delete races", () => {
	const LOAD_BALANCER_ID = "6b2d1f30-4c5e-4f70-9bac-1d2e3f4a5b6c";

	it.each([
		["droplet", DIGITALOCEAN_DROPLET_PRODUCT_ID, "droplets"],
		["database", DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, "databases"],
		["load balancer", DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID, "load_balancers"],
		["volume", DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID, "volumes"],
		[
			"cluster",
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
			"kubernetes_clusters",
		],
		["network", DIGITALOCEAN_VPC_PRODUCT_ID, "vpcs"],
		["firewall", DIGITALOCEAN_FIREWALL_PRODUCT_ID, "firewalls"],
	])(
		"treats a 404 on the %s delete as already gone",
		async (_label, productId, listKey) => {
			// Two reconciles racing is normal. The second finds the resource in the
			// list, deletes it, and gets a 404 — which is the goal state, not a
			// failure to retry or escalate.
			await expect(
				resolverFor(productId).delete(
					request({
						productId,
						...(DIGITALOCEAN_NETWORK_PRODUCT_IDS.includes(productId) && {
							imports: ["thing"],
						}),
						...(productId === DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID && {
							physicalId: LOAD_BALANCER_ID,
						}),
					}),
					pact(
						`${collectionNoun(listKey)} hold thing as it is deleted elsewhere`,
					),
				),
			).resolves.toBeUndefined();
		},
	);

	it.each([
		["droplet", DIGITALOCEAN_DROPLET_PRODUCT_ID, "droplets"],
		["database", DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, "databases"],
		["load balancer", DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID, "load_balancers"],
		["volume", DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID, "volumes"],
		[
			"cluster",
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
			"kubernetes_clusters",
		],
	])(
		"deletes nothing when no %s carries the name",
		async (_label, productId, listKey) => {
			await expect(
				resolverFor(productId).delete(
					request({ productId }),
					pact(`${collectionNoun(listKey)} absent`),
				),
			).resolves.toBeUndefined();
		},
	);

	it("still refuses a delete the provider rejected for another reason", async () => {
		expect(
			await codeOf(() =>
				resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).delete(
					request({ productId: DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID }),
					pact("volumes hold thing while deletes are rate limited"),
				),
			),
		).toBe("RESOLVER_PROVIDER_REJECTED");
	});
});

describe("the spaces credential and clock", () => {
	const desired = { region: "nyc3" };

	function bucketAbsent(): HttpTransport {
		return digitaloceanWorld("bucket hobo-assets absent", {
			pact: DIGITALOCEAN_SPACES_PACT,
		}).transport;
	}

	function readSpaces(
		transport: HttpTransport,
		overrides: Partial<DigitalOceanResolverOptions> = {},
		credentialRef?: string,
	) {
		return resolverFor(DIGITALOCEAN_SPACES_PRODUCT_ID, overrides).read(
			request({
				productId: DIGITALOCEAN_SPACES_PRODUCT_ID,
				logicalId: "hobo-assets",
				desired,
				...(credentialRef === undefined ? undefined : { credentialRef }),
			}),
			transport,
		);
	}

	it("refuses when no spaces resolver was injected", async () => {
		// The control-plane token does not authenticate against the Spaces origin,
		// so falling back to it would produce a signature failure pointing at the
		// wrong credential entirely.
		expect(
			await codeOf(() =>
				readSpaces(bucketAbsent(), {
					resolveSpacesCredential: undefined,
				}),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("refuses an empty spaces ref", async () => {
		expect(await codeOf(() => readSpaces(bucketAbsent(), {}, "  "))).toBe(
			"RESOLVER_CREDENTIAL_MISSING",
		);
	});

	it("refuses a spaces ref that is really a key", async () => {
		expect(await codeOf(() => readSpaces(bucketAbsent(), {}, TOKEN))).toBe(
			"RESOLVER_CREDENTIAL_NOT_A_REF",
		);
	});

	it("refuses when the host's key resolver throws", async () => {
		expect(
			await messageOf(() =>
				readSpaces(bucketAbsent(), {
					resolveSpacesCredential: async () => {
						throw new Error("no such secret");
					},
				}),
			),
		).toContain("no such secret");
	});

	it.each([
		["a missing access key id", { accessKeyId: "", secretAccessKey: "s" }],
		["a missing secret", { accessKeyId: "a", secretAccessKey: "" }],
	])("refuses a pair with %s", async (_label, pair) => {
		// A half-populated pair produces a valid-looking signature that
		// DigitalOcean rejects with a message about the signature rather than
		// about the custody, so the operator debugs the wrong layer.
		expect(
			await codeOf(() =>
				readSpaces(bucketAbsent(), {
					// SAFETY: malformed host material is deliberate input to the credential boundary.
					resolveSpacesCredential: async () => pair as never,
				}),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("accepts a clock given as a number", async () => {
		expect(await readSpaces(bucketAbsent(), { nowMs: NOW_MS })).toBe(undefined);
	});

	it("accepts a clock given as a function", async () => {
		expect(await readSpaces(bucketAbsent(), { nowMs: () => NOW_MS })).toBe(
			undefined,
		);
	});

	it("refuses a missing clock rather than reading the ambient one", async () => {
		// SigV4 signs a timestamp. A resolver reaching for `Date.now()` would be
		// untestable, and the signature would silently depend on when it ran.
		expect(
			await codeOf(() => readSpaces(bucketAbsent(), { nowMs: undefined })),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("refuses a non-finite clock", async () => {
		expect(
			await codeOf(() => readSpaces(bucketAbsent(), { nowMs: Number.NaN })),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("does not demand spaces prerequisites for a control-plane product", async () => {
		// A registry is a catalog. Building one to reconcile a Postgres cluster
		// must not fail for want of an object-storage key pair never sent.
		const outcome = await readDroplet(pact("droplets absent"), {
			nowMs: undefined,
			resolveSpacesCredential: undefined,
		});
		expect(outcome).toBeUndefined();
	});
});
