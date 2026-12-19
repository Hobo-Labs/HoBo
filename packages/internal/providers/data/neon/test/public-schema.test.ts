import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaimableOperationKeyDeriver } from "@hobo/core";
import { type JsonValue, parseJsonValue } from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";
import { afterEach, describe, expect, it } from "vitest";
import {
	createInMemoryIdempotencyStore,
	createNeonClient,
} from "../src/client.js";
import { createNeonClaimableDatabaseDriver } from "../src/driver.js";
import { toProviderFacts, toProvisionReceipt } from "../src/receipt.js";
import {
	createStubCustody,
	FIXTURE_NOW_MS,
	neonApi,
	verifyNeonApisHonouredPact,
} from "./harness.js";

afterEach(verifyNeonApisHonouredPact);

const VENDORED_CUE = fileURLToPath(
	new URL(
		`../../../../../../.tools/cue/v0.18.0/${process.platform === "win32" ? "cue.exe" : "cue"}`,
		import.meta.url,
	),
);
const cue =
	process.env.HOBO_CUE_BIN || (existsSync(VENDORED_CUE) ? VENDORED_CUE : "cue");
const schema = fileURLToPath(
	new URL("../data-models/provider_neon.cue", import.meta.url),
);
function wire(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(wire);
	if (isJsonObject(value)) {
		const result: Record<string, JsonValue> = Object.create(null);
		for (const [key, entry] of Object.entries(value))
			result[key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`)] =
				wire(entry);
		return result;
	}
	return value;
}
function vet(value: JsonValue, definition: string) {
	const folder = mkdtempSync(join(tmpdir(), "neon-public-schema-"));
	try {
		const file = join(folder, "record.json");
		writeFileSync(file, JSON.stringify(wire(value)));
		execFileSync(cue, ["vet", "-c", "-d", definition, schema, file], {
			stdio: "pipe",
		});
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
async function example() {
	const custody = createStubCustody();
	const clock = () => FIXTURE_NOW_MS;
	const driver = createNeonClaimableDatabaseDriver({
		client: createNeonClient({
			transport: neonApi().transport,
			store: createInMemoryIdempotencyStore(),
			clock,
		}),
		custody,
		clock,
	});
	const record = await driver.provision({
		ref: "hobo-test",
		idempotencyKey: "public-schema-fixture",
		resourceRef: "hobo://database",
	});
	const options = {
		custody,
		deriveOperationKey: createClaimableOperationKeyDeriver(
			Uint8Array.from({ length: 32 }, (_, i) => i + 1),
		),
		scope: {
			tenantId: "tenant",
			providerAccountId: "anonymous",
			scopeId: "deployment",
		},
	};
	return {
		receipt: await toProvisionReceipt(record, options),
		facts: await toProviderFacts(record, options),
	};
}
describe("Neon public projection CUE", () => {
	it("accepts actual shipped receipt and fact projections", async () => {
		const { receipt, facts } = await example();
		expect(() =>
			vet(parseJsonValue(JSON.stringify(receipt)), "#NeonProvisionReceipt"),
		).not.toThrow();
		for (const fact of facts)
			expect(() =>
				vet(parseJsonValue(JSON.stringify(fact)), "#NeonProviderFact"),
			).not.toThrow();
	});
	it("rejects legacy native identities and plaintext claim URLs", async () => {
		const { receipt } = await example();
		expect(() =>
			vet(
				parseJsonValue(
					JSON.stringify({ ...receipt, databaseId: "private-native-id" }),
				),
				"#NeonProvisionReceipt",
			),
		).toThrow();
		expect(() =>
			vet(
				parseJsonValue(
					JSON.stringify({
						...receipt,
						claim: {
							...receipt.claim,
							claimRef: "https://provider.example/claim/private",
						},
					}),
				),
				"#NeonProvisionReceipt",
			),
		).toThrow();
	});
});
