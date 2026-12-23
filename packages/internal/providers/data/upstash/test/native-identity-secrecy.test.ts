import { inspect } from "node:util";
import { create } from "@bufbuild/protobuf";
import { ResourceLifecycleObservationRecordSchema } from "@hobo/core";
import { describe, expect, it, vi } from "vitest";
import {
	createInMemoryIdempotencyStore,
	createUpstashClient,
	type IdempotencyStore,
} from "../src/client.js";
import { compileUpstashTemporaryRedis } from "../src/compile.js";
import {
	createUpstashTemporaryRedisDriver,
	manualTeardownGuidance,
	type UpstashDriverOptions,
} from "../src/driver.js";
import { redactProviderText, UpstashProviderError } from "../src/errors.js";
import {
	scanForCredentialMaterial,
	toProviderFacts,
	toProvisionReceipt,
} from "../src/receipt.js";
import {
	createStubCustody,
	createStubTransport,
	FAKE_CONSOLE_URL,
	FAKE_DATABASE_ID,
	FAKE_METRICS_URL,
	FIXTURE_CREATED_AT_MS,
	FIXTURE_EXPIRES_AT_MS,
	type StubResponse,
	VALID_PAYLOAD,
} from "./fixtures/index.js";
import { publicOptions } from "./public-serialization.js";

const RESOURCE_REF = "yard/demo/cache";
const CLAIM = {
	claimedAtMs: FIXTURE_CREATED_AT_MS,
	attestedBy: "operator",
	evidenceRef: "hobo.evidence/claim/demo",
};

function harness(
	options: {
		readonly script?: readonly StubResponse[];
		readonly throws?: readonly Error[];
		readonly store?: IdempotencyStore;
		readonly probe?: UpstashDriverOptions["probe"];
		readonly retirement?: UpstashDriverOptions["retirement"];
	} = {},
) {
	let now = FIXTURE_CREATED_AT_MS;
	const clock = () => now;
	const transport = createStubTransport(options);
	const custody = createStubCustody();
	const client = createUpstashClient({
		transport,
		store: options.store ?? createInMemoryIdempotencyStore(),
		clock,
		maxReadAttempts: 1,
	});
	const driver = createUpstashTemporaryRedisDriver({
		client,
		custody,
		clock,
		probe: options.probe,
		retirement: options.retirement,
	});
	return {
		transport,
		custody,
		client,
		driver,
		expire: () => {
			now = FIXTURE_EXPIRES_AT_MS + 1;
		},
		provision: () =>
			driver.provision({
				resourceRef: RESOURCE_REF,
				idempotencyKey: FAKE_DATABASE_ID,
			}),
	};
}

function expectNoId(...outputs: readonly object[]) {
	const text = outputs
		.map((output) =>
			[JSON.stringify(output), inspect(output, { depth: null })].join("\n"),
		)
		.join("\n")
		.toLowerCase();
	expect(text.replaceAll("-", "")).not.toContain(
		FAKE_DATABASE_ID.replaceAll("-", ""),
	);
	expect(text).not.toContain("start-redis/console/fa1cefa1");
}

async function failure(
	run: () => Promise<object | undefined> | object | undefined,
) {
	try {
		await run();
	} catch (error) {
		if (error instanceof UpstashProviderError) return error;
		throw error;
	}
	throw new Error("expected an UpstashProviderError");
}

const lifecycleContext = {
	tenantId: "tenant",
	providerId: "upstash",
	providerAccountId: "anonymous",
	productId: "upstash.temporary-redis/v1",
	resourceId: RESOURCE_REF,
	operationId: "retire:cache",
	nowMs: FIXTURE_CREATED_AT_MS,
	maxAgeMs: 1000,
};

describe("the database ID in successful output", () => {
	it("reaches no plan, binding, receipt, fact, claim, teardown or metrics result", async () => {
		const fx = harness({
			script: [
				{ status: 200, body: VALID_PAYLOAD },
				{ status: 200, body: '{"keys":4}' },
			],
		});
		const record = await fx.provision();
		const claimed = fx.driver.attestClaim(record, CLAIM);
		const metrics = await fx.driver.observeMetrics(FAKE_DATABASE_ID);
		expect(metrics.keys).toBe(4);
		expect(record.binding).toBeDefined();
		expectNoId(
			compileUpstashTemporaryRedis({
				resourceRef: RESOURCE_REF,
				idempotencyKey: FAKE_DATABASE_ID,
			}),
			record.binding ?? {},
			metrics,
			await toProvisionReceipt(record, publicOptions(fx.custody)),
			await toProviderFacts(claimed, publicOptions(fx.custody)),
			fx.driver.verifyClaim(record),
			fx.driver.verifyClaim(claimed),
			manualTeardownGuidance(record),
			manualTeardownGuidance(claimed),
		);
	});

	it("stays reachable for the owner through custody and the private record", async () => {
		const fx = harness();
		const record = await fx.provision();
		const ref = record.binding?.metadataRefs?.nativeIdentityRef ?? "";
		expect(fx.custody.deposited.get(ref)).toBe(FAKE_DATABASE_ID);
		expect(record.claim.claimUrl).toBe(FAKE_CONSOLE_URL);
		const receipt = await toProvisionReceipt(record, publicOptions(fx.custody));
		expect(fx.custody.deposited.get(receipt.claim.claimRef)).toBe(
			FAKE_CONSOLE_URL,
		);
	});

	it("gives a plan a stable digest that changes with the key", () => {
		const plan = (idempotencyKey: string) =>
			compileUpstashTemporaryRedis({
				resourceRef: RESOURCE_REF,
				idempotencyKey,
			}).create.idempotencyKeyDigest;
		expect(plan(FAKE_DATABASE_ID)).toMatch(/^sha256:[0-9a-f]{64}$/u);
		expect(plan(FAKE_DATABASE_ID)).toBe(plan(FAKE_DATABASE_ID));
		expect(plan(FAKE_DATABASE_ID)).not.toBe(
			plan("fa1cefa1-ce00-4000-8000-000000000002"),
		);
	});

	it("is removed from what a probe reports", async () => {
		const fx = harness({
			probe: {
				async probe() {
					return { reachable: true, detail: `PONG from ${FAKE_DATABASE_ID}` };
				},
			},
		});
		const verification = await fx.driver.verifyOwnership(await fx.provision());
		expect(verification.verified).toBe(true);
		expectNoId(verification);
	});
});

describe("a resourceRef that carries the database ID", () => {
	it.each([
		["as written", `cache/${FAKE_DATABASE_ID}`],
		["without hyphens", `cache/${FAKE_DATABASE_ID.replaceAll("-", "")}`],
		["in upper case", `cache/${FAKE_DATABASE_ID.toUpperCase()}`],
	])("is refused %s before any request", async (_case, resourceRef) => {
		const fx = harness();
		const spec = { resourceRef, idempotencyKey: FAKE_DATABASE_ID };
		for (const error of [
			await failure(() => fx.driver.provision(spec)),
			await failure(() => compileUpstashTemporaryRedis(spec)),
		]) {
			expect(error.code).toBe("SECRET_REFERENCE_INVALID");
			expectNoId(error);
		}
		expect(fx.transport.requests).toHaveLength(0);
	});
});

describe("the database ID in errors", () => {
	it.each([
		`db_${FAKE_DATABASE_ID}`,
		`x${FAKE_DATABASE_ID.replaceAll("-", "")}`,
	])("is redacted when glued to other characters: %s", (text) => {
		expect(redactProviderText(`before ${text} after`)).not.toContain(
			"00000001",
		);
	});

	it("is found by the credential scan without knowing the record", () => {
		expect(
			scanForCredentialMaterial({ note: `db_${FAKE_DATABASE_ID}` }).map(
				(hit) => hit.rule,
			),
		).toContain("native-database-id");
	});

	it("is absent from transport failures and their causes", async () => {
		const leak = () => new Error(`socket closed on ${FAKE_METRICS_URL}`);
		const create = await failure(() =>
			harness({ throws: [leak()] }).provision(),
		);
		const metrics = await failure(() =>
			harness({ throws: [leak()] }).driver.observeMetrics(FAKE_DATABASE_ID),
		);
		for (const error of [create, metrics]) {
			expect(error.code).toBe("PROVIDER_OPERATION_AMBIGUOUS");
			expect(error.cause).toBeInstanceOf(Error);
			expectNoId(error);
		}
	});

	it("is absent when the provider reports the database gone or echoes it", async () => {
		for (const stub of [
			{ status: 404 },
			{ status: 500, body: `no shard for ${FAKE_DATABASE_ID}` },
			{ status: 302, headers: { location: FAKE_CONSOLE_URL } },
			{ status: 200, body: `<p>${FAKE_DATABASE_ID}</p>` },
		])
			expectNoId(
				await failure(() =>
					harness({ script: [stub] }).driver.observeMetrics(FAKE_DATABASE_ID),
				),
			);
	});

	it("is absent when the private store fails", async () => {
		const broken = async (key: string | { readonly key: string }) => {
			throw new Error(`cannot use ${JSON.stringify(key)}`);
		};
		const error = await failure(() =>
			harness({
				store: { visibility: "private-custody", get: broken, put: broken },
			}).provision(),
		);
		expect(error.code).toBe("SECRET_CUSTODY_UNAVAILABLE");
		expectNoId(error);
	});

	it("is absent from every lifecycle refusal", async () => {
		const fx = harness();
		const record = await fx.provision();
		const claimed = fx.driver.attestClaim(record, CLAIM);
		const errors = [
			await failure(() => fx.driver.destroy(record)),
			await failure(() => fx.driver.destroy(claimed)),
		];
		fx.expire();
		errors.push(
			await failure(async () => {
				fx.driver.assertLeaseLive(record);
				return undefined;
			}),
			await failure(async () => {
				fx.driver.assertClaimable(record);
				return undefined;
			}),
		);
		expectNoId(...errors);
	});

	it("is absent from retirement failures, and evidence that names it is refused", async () => {
		const observation = (evidenceRef: string) =>
			harness({
				retirement: async (record, context) =>
					create(ResourceLifecycleObservationRecordSchema, {
						...context,
						physicalId: record.databaseId,
						status: "absent",
						operationTerminal: true,
						observedAtMs: context.nowMs,
						evidenceRef,
						usageFinal: true,
						settledMicros: 0,
						usageEvidenceRef: "provider://final-usage",
					}),
			});
		const throwing = harness({
			retirement: async (record) => {
				throw new Error(`no record of ${record.databaseId}`);
			},
		});
		for (const fx of [
			throwing,
			observation(`provider://retired/${FAKE_DATABASE_ID}`),
		]) {
			const record = await fx.provision();
			const error = await failure(() =>
				fx.driver.destroy(record, lifecycleContext),
			);
			expect(error.code).toBe("CLEANUP_FAILED");
			expectNoId(error);
		}
		const good = observation("provider://retirement");
		const outcome = await good.driver.destroy(
			await good.provision(),
			lifecycleContext,
		);
		expect(outcome.destroyed).toBe(true);
		expectNoId(outcome);
	});
});

describe("the database ID in logs", () => {
	it("is never written to the console by the whole lifecycle", async () => {
		const written: string[] = [];
		const spies = (["log", "info", "warn", "error", "debug"] as const).map(
			(level) =>
				vi.spyOn(console, level).mockImplementation((...parts) => {
					written.push(inspect(parts, { depth: null }));
				}),
		);
		try {
			const fx = harness();
			const record = await fx.provision();
			await fx.driver.observe({
				resourceRef: RESOURCE_REF,
				idempotencyKey: FAKE_DATABASE_ID,
				previous: record,
			});
			await failure(() => fx.driver.destroy(record));
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(written).toEqual([]);
	});
});
