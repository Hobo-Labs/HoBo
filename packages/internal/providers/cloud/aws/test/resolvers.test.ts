// The AWS resource resolvers, driven against an injected fake transport that
// models an AWS account.
//
// What these tests are for: the resolvers are the only thing between "the Yard
// says AWS can allocate this" and "this exists in the account", and the
// property that makes them safe to re-run after a crashed half-apply is
// convergence. So the shape of nearly every case below is the same: reconcile
// twice, then assert one resource, the same physicalId, and exactly one create
// call. A resolver that duplicates a resource on every retry passes a
// create-once test and fails this one.
//
// The credential law gets its own pass: the secret access key must appear in
// no request at all (SigV4 sends a signature, never the key), the access key
// id must appear only in the `authorization` header, and neither may reach an
// outcome, an output bag, or a message — including the messages built from AWS
// error bodies, which echo request context.
//
// HONEST SCOPE: the transport here is a fake. These tests prove request
// formation, convergence, refusal codes, and redaction. They prove nothing
// about a live AWS account — that needs real credentials and real egress,
// neither of which a unit test supplies. The signature itself is proved
// separately, in `@hobo/core`, against the official SigV4 vectors.

import type { AwsCredentials } from "@hobo/aws-sigv4";
import {
	type CapabilitySlot,
	parseResolveOutcome,
	parseResolveRequest,
	type ResolveOutcome,
	ResolverError,
	type TransportRequest,
} from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	AWS_DEFAULT_BINDINGS,
	AWS_DYNAMODB_PRODUCT_ID,
	AWS_RESOLVED_PRODUCT_IDS,
	AWS_S3_PRODUCT_ID,
	AWS_SECRETS_MANAGER_PRODUCT_ID,
	AWS_SNS_PRODUCT_ID,
	AWS_SQS_FIFO_PRODUCT_ID,
	AWS_SQS_PRODUCT_ID,
	AWS_SSM_PARAMETER_PRODUCT_ID,
	AWS_UNRESOLVED_PRODUCT_IDS,
	awsResolverRegistry,
	guardedAwsTransport,
} from "../src/index.js";
import {
	createFakeAws,
	emptyAccount,
	FAKE_ACCOUNT,
	FAKE_REGION,
	type FakeAccount,
	type FakeAws,
	formParameters,
	formString,
	jsonFault,
	reply,
} from "./support/fake-aws.js";

const REGION = FAKE_REGION;
const ACCOUNT = FAKE_ACCOUNT;
const OWNER = `sha256:${"a1".repeat(32)}`;
const CREDENTIAL_REF = "secret://camp/aws-deploy";

/** Fictional material. The point of the credential tests is that it leaks nowhere. */
const CREDENTIALS: AwsCredentials = {
	accessKeyId: "AKIAHOBOFAKEKEYID001",
	secretAccessKey: "n0tARealSecretAccessKey0000000000000000x",
	sessionToken: "FwoGZXIvYXdzEHOBOFAKESESSIONTOKEN",
};

/** A frozen instant, so a signed request is byte-stable across runs. */
const NOW_MS = Date.parse("2026-03-04T05:06:07.000Z");

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
	readonly account: FakeAccount;
	readonly aws: FakeAws;
	reconcile(product: ProductCase): Promise<ResolveOutcome>;
	read(product: ProductCase): Promise<ResolveOutcome | undefined>;
	remove(product: ProductCase): Promise<void>;
}

interface ProductCase {
	readonly label: string;
	readonly productId: string;
	readonly slot: CapabilitySlot;
	readonly logicalId: string;
	readonly desired: JsonObject;
	/** How many of this product exist in the fake account. */
	count(account: FakeAccount): number;
	/** Does this request create the resource (as opposed to reading it)? */
	isCreate(request: TransportRequest): boolean;
}

function harness(
	account: FakeAccount = emptyAccount(),
	credentials: AwsCredentials = CREDENTIALS,
): Harness {
	const aws = createFakeAws(account);
	const registry = awsResolverRegistry({
		region: REGION,
		nowMs: NOW_MS,
		resolveCredential: async (ref) => {
			if (ref !== CREDENTIAL_REF) throw new Error(`unknown credential ${ref}`);
			return credentials;
		},
	});
	const transport = guardedAwsTransport(aws.transport, REGION);

	function requestFor(product: ProductCase) {
		return parseResolveRequest({
			ref: {
				slot: product.slot,
				productId: product.productId,
				logicalId: product.logicalId,
			},
			desired: product.desired,
			credentialRef: CREDENTIAL_REF,
			owner: OWNER,
		});
	}

	function resolverFor(product: ProductCase) {
		const resolver = registry.get(product.productId);
		if (resolver === undefined) {
			throw new Error(`no resolver for ${product.productId}`);
		}
		return resolver;
	}

	return {
		account,
		aws,
		async reconcile(product) {
			return resolverFor(product).reconcile(requestFor(product), transport);
		},
		async read(product) {
			const resolver = resolverFor(product);
			return resolver.read?.(requestFor(product), transport);
		},
		async remove(product) {
			await resolverFor(product).delete(requestFor(product), transport);
		},
	};
}

function hasTarget(request: TransportRequest, operation: string): boolean {
	return (request.headers["x-amz-target"] ?? "").endsWith(`.${operation}`);
}

function hasAction(request: TransportRequest, action: string): boolean {
	return formString(formParameters(request.body), "Action") === action;
}

const PRODUCTS: readonly ProductCase[] = [
	{
		label: "S3 bucket",
		productId: AWS_S3_PRODUCT_ID,
		slot: "bucket",
		logicalId: "hobo-orders",
		desired: { versioning: true, publicAccessBlocked: true },
		count: (account) => account.buckets.size,
		isCreate: (request) =>
			request.method === "PUT" && new URL(request.url).search === "",
	},
	{
		label: "DynamoDB table",
		productId: AWS_DYNAMODB_PRODUCT_ID,
		slot: "kv",
		logicalId: "hobo-sessions",
		desired: { billingMode: "on-demand", partitionKey: "sessionId" },
		count: (account) => account.tables.size,
		isCreate: (request) => hasTarget(request, "CreateTable"),
	},
	{
		label: "SQS standard queue",
		productId: AWS_SQS_PRODUCT_ID,
		slot: "queue",
		logicalId: "hobo-jobs",
		desired: { visibilityTimeoutSeconds: 45 },
		count: (account) => account.queues.size,
		isCreate: (request) => hasAction(request, "CreateQueue"),
	},
	{
		label: "SQS FIFO queue",
		productId: AWS_SQS_FIFO_PRODUCT_ID,
		slot: "queue",
		logicalId: "hobo-ordered",
		desired: {},
		count: (account) => account.queues.size,
		isCreate: (request) => hasAction(request, "CreateQueue"),
	},
	{
		label: "SNS topic",
		productId: AWS_SNS_PRODUCT_ID,
		slot: "topic",
		logicalId: "hobo-events",
		desired: {},
		count: (account) => account.topics.size,
		isCreate: (request) => hasAction(request, "CreateTopic"),
	},
	{
		label: "Secrets Manager secret",
		productId: AWS_SECRETS_MANAGER_PRODUCT_ID,
		slot: "secretRef",
		logicalId: "hobo-stripe",
		desired: { description: "payment provider key" },
		count: (account) => account.secrets.size,
		isCreate: (request) => hasTarget(request, "CreateSecret"),
	},
	{
		label: "SSM parameter",
		productId: AWS_SSM_PARAMETER_PRODUCT_ID,
		slot: "secretRef",
		logicalId: "hobo-endpoint",
		desired: { value: "https://api.example.com", tier: "standard" },
		count: (account) => account.parameters.size,
		isCreate: (request) => hasTarget(request, "PutParameter"),
	},
];

// ---------------------------------------------------------------------------
// Convergence — the property the whole module exists for
// ---------------------------------------------------------------------------

describe.each(PRODUCTS)("$label convergence", (product) => {
	it("creates the resource on the first reconcile", async () => {
		const runner = harness();
		const outcome = await runner.reconcile(product);

		expect(outcome.action).toBe("create");
		expect(outcome.physicalId.length).toBeGreaterThan(0);
		expect(product.count(runner.account)).toBe(1);
		// The outcome is what a caller records, so it has to survive core's
		// parse boundary — including its screen for credential-shaped keys.
		expect(parseResolveOutcome(outcome)).toBeDefined();
	});

	it("reconciles twice into one resource, one physicalId, and exactly one create call", async () => {
		const runner = harness();
		const first = await runner.reconcile(product);
		const second = await runner.reconcile(product);

		expect(product.count(runner.account)).toBe(1);
		expect(second.physicalId).toBe(first.physicalId);
		expect(second.action).not.toBe("create");
		expect(runner.aws.calls.filter(product.isCreate)).toHaveLength(1);
	});

	it("reads back what it created", async () => {
		const runner = harness();
		const created = await runner.reconcile(product);
		const observed = await runner.read(product);

		expect(observed?.physicalId).toBe(created.physicalId);
	});

	it("deletes the resource", async () => {
		const runner = harness();
		await runner.reconcile(product);
		await runner.remove(product);

		expect(product.count(runner.account)).toBe(0);
	});

	it("treats delete of an absent resource as success", async () => {
		const runner = harness();
		await expect(runner.remove(product)).resolves.toBeUndefined();
		expect(product.count(runner.account)).toBe(0);
	});

	it("reads nothing when the resource does not exist", async () => {
		const runner = harness();
		await expect(runner.read(product)).resolves.toBeUndefined();
	});

	it("never emits replace", async () => {
		const runner = harness();
		const first = await runner.reconcile(product);
		const second = await runner.reconcile(product);

		expect([first.action, second.action]).not.toContain("replace");
	});
});

// ---------------------------------------------------------------------------
// The credential law
// ---------------------------------------------------------------------------

describe("credentials never leave the authorization header", () => {
	it("sends the access key id only in authorization and the secret nowhere", async () => {
		const runner = harness();
		for (const product of PRODUCTS) await runner.reconcile(product);

		expect(runner.aws.calls.length).toBeGreaterThan(0);
		for (const call of runner.aws.calls) {
			const serialized = `${call.url}\n${call.body ?? ""}`;
			expect(serialized).not.toContain(CREDENTIALS.secretAccessKey);
			expect(serialized).not.toContain(CREDENTIALS.accessKeyId);
			for (const [name, value] of Object.entries(call.headers)) {
				if (value.includes(CREDENTIALS.accessKeyId)) {
					expect(name).toBe("authorization");
				}
				// SigV4 sends a signature derived from the secret, never the
				// secret; a transport carrying it would mean the signer leaked.
				expect(value).not.toContain(CREDENTIALS.secretAccessKey);
			}
			expect(call.headers.authorization).toContain("AWS4-HMAC-SHA256");
		}
	});

	it("keeps credential material out of every outcome", async () => {
		const runner = harness();
		for (const product of PRODUCTS) {
			const outcome = await runner.reconcile(product);
			const serialized = JSON.stringify(outcome);
			expect(serialized).not.toContain(CREDENTIALS.accessKeyId);
			expect(serialized).not.toContain(CREDENTIALS.secretAccessKey);
			expect(serialized).not.toContain(CREDENTIALS.sessionToken ?? "");
		}
	});

	it("signs the same request the same way twice, because the clock is injected", async () => {
		const first = harness();
		const second = harness();
		await first.reconcile(productAt(0));
		await second.reconcile(productAt(0));

		expect(second.aws.calls.map((call) => call.headers.authorization)).toEqual(
			first.aws.calls.map((call) => call.headers.authorization),
		);
	});
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/** Vitest's `rejects` loses the typed code, so the refusal is caught by hand. */
async function refusal(run: () => Promise<void>): Promise<ResolverError> {
	try {
		await run();
	} catch (cause) {
		if (cause instanceof ResolverError) return cause;
		throw cause;
	}
	throw new Error("expected a ResolverError, but the call resolved");
}

function productAt(index: number): ProductCase {
	const product = PRODUCTS[index];
	if (product === undefined) {
		throw new Error(`expected product at ${index}`);
	}
	return product;
}

describe("refusals carry a typed code and no credential material", () => {
	const bucket = productAt(0);
	const table = productAt(1);
	const queue = productAt(2);

	it("turns an AWS error body into a redacted RESOLVER_PROVIDER_REJECTED", async () => {
		const runner = harness();
		runner.aws.stub(
			(request) => hasTarget(request, "DescribeTable"),
			jsonFault(
				403,
				"AccessDeniedException",
				`User: arn:aws:iam::${ACCOUNT}:user/deploy with key ${CREDENTIALS.accessKeyId} and secret ${CREDENTIALS.secretAccessKey} is not authorized`,
			),
		);

		const error = await refusal(() => runner.reconcile(table));

		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(error.message).not.toContain(CREDENTIALS.secretAccessKey);
		expect(error.message).not.toContain(CREDENTIALS.accessKeyId);
		expect(error.message).toContain("AccessDeniedException");
	});

	it("refuses an unparseable success body with RESOLVER_OUTPUT_UNPARSEABLE", async () => {
		const runner = harness();
		runner.aws.stub(
			(request) => hasTarget(request, "DescribeTable"),
			reply(200, "<html>a proxy sign-in page, not DynamoDB</html>"),
		);

		const error = await refusal(() => runner.reconcile(table));

		expect(error.code).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("refuses a success body missing the field that identifies the resource", async () => {
		const runner = harness();
		runner.aws.stub(
			(request) => hasAction(request, "CreateQueue"),
			reply(
				200,
				"<CreateQueueResponse><CreateQueueResult/></CreateQueueResponse>",
			),
		);

		const error = await refusal(() => runner.reconcile(queue));

		expect(error.code).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("refuses a credentialRef that is not a locator", async () => {
		const registry = awsResolverRegistry({
			region: REGION,
			nowMs: NOW_MS,
			resolveCredential: async () => CREDENTIALS,
		});
		const resolver = registry.get(AWS_S3_PRODUCT_ID);
		const aws = createFakeAws(emptyAccount());

		const error = await refusal(async () =>
			resolver?.reconcile(
				{
					ref: {
						slot: "bucket",
						productId: AWS_S3_PRODUCT_ID,
						logicalId: "hobo-orders",
					},
					desired: {},
					credentialRef: "AKIAHOBOFAKEKEYID001",
				},
				guardedAwsTransport(aws.transport, REGION),
			),
		);

		expect(error.code).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
		expect(aws.calls).toHaveLength(0);
	});

	it("refuses an empty credentialRef before spending a call", async () => {
		const registry = awsResolverRegistry({
			region: REGION,
			nowMs: NOW_MS,
			resolveCredential: async () => CREDENTIALS,
		});
		const aws = createFakeAws(emptyAccount());

		const error = await refusal(async () =>
			registry.get(AWS_S3_PRODUCT_ID)?.reconcile(
				{
					ref: {
						slot: "bucket",
						productId: AWS_S3_PRODUCT_ID,
						logicalId: "hobo-orders",
					},
					desired: {},
					credentialRef: "   ",
				},
				guardedAwsTransport(aws.transport, REGION),
			),
		);

		expect(error.code).toBe("RESOLVER_CREDENTIAL_MISSING");
		expect(aws.calls).toHaveLength(0);
	});

	it("refuses a credential the host cannot resolve", async () => {
		const runner = harness(emptyAccount(), {
			accessKeyId: "",
			secretAccessKey: "",
		});

		const error = await refusal(() => runner.reconcile(bucket));

		expect(error.code).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("refuses a request handed to the wrong resolver", async () => {
		const registry = awsResolverRegistry({
			region: REGION,
			nowMs: NOW_MS,
			resolveCredential: async () => CREDENTIALS,
		});
		const aws = createFakeAws(emptyAccount());

		// The S3 resolver, handed a DynamoDB request: routing by hand instead of
		// through the registry is how a deploy calls an API nobody reviewed.
		const error = await refusal(async () =>
			registry.get(AWS_S3_PRODUCT_ID)?.reconcile(
				parseResolveRequest({
					ref: {
						slot: "kv",
						productId: AWS_DYNAMODB_PRODUCT_ID,
						logicalId: "hobo-sessions",
					},
					desired: {},
					credentialRef: CREDENTIAL_REF,
				}),
				guardedAwsTransport(aws.transport, REGION),
			),
		);

		expect(error.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(aws.calls).toHaveLength(0);
	});

	it("refuses a SecureString SSM parameter rather than carrying its value", async () => {
		const runner = harness();

		const error = await refusal(() =>
			runner.reconcile({
				...productAt(6),
				desired: { value: "hunter2", type: "SecureString" },
			}),
		);

		expect(error.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(error.message).toContain("SecureString");
	});

	it("refuses provisioned DynamoDB billing with no declared capacity", async () => {
		const runner = harness();

		const error = await refusal(() =>
			runner.reconcile({ ...table, desired: { billingMode: "provisioned" } }),
		);

		expect(error.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("refuses a region it will not interpolate into a hostname", () => {
		expect(() =>
			awsResolverRegistry({
				region: "not a region",
				nowMs: NOW_MS,
				resolveCredential: async () => CREDENTIALS,
			}),
		).toThrow(/aws region/u);
	});
});

// ---------------------------------------------------------------------------
// Per-product behaviour worth pinning
// ---------------------------------------------------------------------------

describe("product-specific behaviour", () => {
	it("applies the S3 versioning and public-access deltas, then stops", async () => {
		const runner = harness();
		const created = await runner.reconcile(productAt(0));

		expect(created.action).toBe("create");
		expect(runner.account.buckets.get("hobo-orders")).toEqual({
			location: REGION,
			versioning: "Enabled",
			publicAccessBlocked: true,
		});

		const settled = await runner.reconcile(productAt(0));
		expect(settled.action).toBe("adopt");
		expect(settled.outputs.versioning).toBe("Enabled");
	});

	it("reports noop when the request already names the physical id", async () => {
		const runner = harness();
		await runner.reconcile(productAt(0));

		const registry = awsResolverRegistry({
			region: REGION,
			nowMs: NOW_MS,
			resolveCredential: async () => CREDENTIALS,
		});
		const outcome = await registry.get(AWS_S3_PRODUCT_ID)?.reconcile(
			parseResolveRequest({
				ref: {
					slot: "bucket",
					productId: AWS_S3_PRODUCT_ID,
					logicalId: "hobo-orders",
					physicalId: "hobo-orders",
				},
				desired: { versioning: true, publicAccessBlocked: true },
				credentialRef: CREDENTIAL_REF,
				owner: OWNER,
			}),
			guardedAwsTransport(runner.aws.transport, REGION),
		);

		expect(outcome?.action).toBe("noop");
	});

	it("reports immutable S3 region drift as a diagnostic rather than replacing", async () => {
		const account = emptyAccount();
		account.tags.set("s3:hobo-orders", { "hobo:owner": OWNER });
		account.buckets.set("hobo-orders", {
			location: "eu-west-1",
			versioning: "Enabled",
			publicAccessBlocked: true,
		});
		const runner = harness(account);

		const outcome = await runner.reconcile(productAt(0));

		expect(outcome.action).not.toBe("replace");
		expect(outcome.diagnostics.join(" ")).toMatch(/immutable/u);
	});

	it("reports immutable DynamoDB key drift as a diagnostic rather than replacing", async () => {
		const account = emptyAccount();
		account.tags.set("dynamodb:hobo-sessions", { "hobo:owner": OWNER });
		account.tables.set("hobo-sessions", {
			partitionKey: "id",
			billingMode: "PAY_PER_REQUEST",
		});
		const runner = harness(account);

		const outcome = await runner.reconcile(productAt(1));

		expect(outcome.action).not.toBe("replace");
		expect(outcome.diagnostics.join(" ")).toMatch(/immutable/u);
	});

	it("updates a DynamoDB billing mode in place", async () => {
		const account = emptyAccount();
		account.tags.set("dynamodb:hobo-sessions", { "hobo:owner": OWNER });
		account.tables.set("hobo-sessions", {
			partitionKey: "sessionId",
			billingMode: "PROVISIONED",
		});
		const runner = harness(account);

		const outcome = await runner.reconcile(productAt(1));

		expect(outcome.action).toBe("update");
		expect(account.tables.get("hobo-sessions")?.billingMode).toBe(
			"PAY_PER_REQUEST",
		);
	});

	it("names a FIFO queue with the .fifo suffix AWS requires", async () => {
		const runner = harness();
		const outcome = await runner.reconcile(productAt(3));

		expect([...runner.account.queues.keys()]).toEqual(["hobo-ordered.fifo"]);
		expect(
			runner.account.queues.get("hobo-ordered.fifo")?.attributes.FifoQueue,
		).toBe("true");
		expect(outcome.outputs.fifo).toBe(true);
	});

	it("sets an SQS visibility timeout on create and converges without resetting it", async () => {
		const runner = harness();
		await runner.reconcile(productAt(2));

		expect(
			runner.account.queues.get("hobo-jobs")?.attributes.VisibilityTimeout,
		).toBe("45");

		await runner.reconcile(productAt(2));
		expect(
			runner.aws.calls.filter((call) => hasAction(call, "SetQueueAttributes")),
		).toHaveLength(0);
	});

	it("creates a Secrets Manager secret with no version, and says so", async () => {
		const runner = harness();
		const outcome = await runner.reconcile(productAt(5));

		const bodies = runner.aws.calls
			.filter((call) => hasTarget(call, "CreateSecret"))
			.map((call) => call.body ?? "");
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).not.toContain("SecretString");
		expect(bodies[0]).not.toContain("SecretBinary");
		const token = parseJsonObject(bodies[0] ?? "{}").ClientRequestToken;
		expect(token).toMatch(/^[a-f0-9]{64}$/u);
		const retry = harness();
		await retry.reconcile(productAt(5));
		const retryBody = retry.aws.calls.find((call) =>
			hasTarget(call, "CreateSecret"),
		)?.body;
		expect(parseJsonObject(retryBody ?? "{}").ClientRequestToken).toBe(token);
		expect(outcome.outputs.arn).toMatch(/^arn:aws:secretsmanager:/u);
		expect(outcome.diagnostics.join(" ")).toMatch(/no version/u);
	});

	it("diagnoses an S3 storage class it cannot apply", async () => {
		const runner = harness();
		const outcome = await runner.reconcile({
			...productAt(0),
			desired: { storageClass: "intelligent-tiering" },
		});

		expect(outcome.diagnostics.join(" ")).toMatch(/storageClass/u);
	});
});

// ---------------------------------------------------------------------------
// Coverage is a declaration, not an accident
// ---------------------------------------------------------------------------

describe("catalog coverage", () => {
	/** Every product id the AWS Yard catalog offers. */
	function catalogProductIds(): readonly string[] {
		const ids = new Set<string>();
		for (const entries of Object.values(AWS_DEFAULT_BINDINGS)) {
			for (const binding of entries ?? []) {
				if (binding.productId !== undefined) ids.add(binding.productId);
			}
		}
		return [...ids].sort();
	}

	it("resolves exactly the catalog products that are not declared unresolved", () => {
		const uncovered = catalogProductIds().filter(
			(id) => !AWS_RESOLVED_PRODUCT_IDS.includes(id),
		);

		expect(uncovered).toEqual([...AWS_UNRESOLVED_PRODUCT_IDS]);
	});

	it("declares no unresolved id that it also resolves", () => {
		for (const id of AWS_UNRESOLVED_PRODUCT_IDS) {
			expect(AWS_RESOLVED_PRODUCT_IDS).not.toContain(id);
		}
	});

	it("registers one resolver per resolved product, id-sorted", () => {
		const registry = awsResolverRegistry({
			region: REGION,
			nowMs: NOW_MS,
			resolveCredential: async () => CREDENTIALS,
		});

		expect(registry.list().map((resolver) => resolver.productId)).toEqual([
			...AWS_RESOLVED_PRODUCT_IDS,
		]);
		for (const resolver of registry.list()) {
			expect(resolver.providerId).toBe("aws");
		}
	});
});
