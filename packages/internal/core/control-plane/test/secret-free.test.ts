import { describe, expect, it } from "vitest";
import {
	assertSecretFree,
	createSecretFreeDiff,
	createSecretFreeStatus,
} from "../src/cd/secret-free.js";

const SAMPLE = "EXAMPLE-VALUE";
const SAMPLE_KEY_ID = `AKIA${"EXAMPLE0".repeat(2)}`;

function statusOf(
	outputs: Parameters<typeof createSecretFreeStatus>[0]["outputs"],
) {
	return createSecretFreeStatus({
		resourceId: "database",
		state: "ready",
		outputs,
	});
}

describe("secret-free status", () => {
	it.each([
		["a list of records", [{ password: SAMPLE }]],
		["a list of strings", [SAMPLE]],
		["a nested list", [[{ password: SAMPLE }]]],
		["a record", { password: SAMPLE }],
	])("replaces %s with a reference to its hash", (_name, users) => {
		const status = statusOf({ users });
		expect(JSON.stringify(status)).not.toContain(SAMPLE);
		expect(status.outputs.users).toEqual({
			kind: "valueRef",
			ref: expect.stringMatching(/^valueRef:users:[0-9a-f]{64}$/u),
		});
		expect(status.secretRefs).toHaveLength(1);
		assertSecretFree(status);
	});

	it("gives different lists different references", () => {
		expect(statusOf({ users: ["a"] }).secretRefs).not.toEqual(
			statusOf({ users: ["b"] }).secretRefs,
		);
	});

	it("keeps plain values readable", () => {
		expect(
			statusOf({ endpoint: "https://db.example", port: 5432, note: null }),
		).toMatchObject({
			outputs: { endpoint: "https://db.example", port: "5432", note: "" },
			secretRefs: [],
		});
	});
});

describe("secret-free diff", () => {
	it("replaces a summary that holds a known credential format", () => {
		const diff = createSecretFreeDiff({
			summary: `rotate ${SAMPLE_KEY_ID}`,
			changes: [],
		});
		expect(diff.summary).toMatch(/^secretRef:summary:[0-9a-f]{16}$/u);
		assertSecretFree(diff);
	});

	it("keeps an ordinary summary", () => {
		expect(
			createSecretFreeDiff({ summary: "1 resource changes", changes: [] })
				.summary,
		).toBe("1 resource changes");
	});
});
