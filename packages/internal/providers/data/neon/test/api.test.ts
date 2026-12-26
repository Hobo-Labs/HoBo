import { parseJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	parseNeonClaimCode,
	parseNeonClaimProgress,
	parseNeonCredentials,
	parseNeonIdentity,
	parseNeonRegistration,
	serializeNeonIdentity,
} from "../src/api.js";
import { NeonProviderError } from "../src/errors.js";
import { FIXTURE_IDENTITY, FIXTURE_NOW_MS, recordedBody } from "./harness.js";

const contractChange = { code: "PROVIDER_CONTRACT_CHANGED" };

function changed(
	body: string,
	fields: Parameters<typeof JSON.stringify>[0],
): string {
	return JSON.stringify(
		Object.assign(Object.create(null), parseJsonObject(body), fields),
	);
}

describe("Claimable Neon responses", () => {
	it("reads the project identity and its provider-reported expiry", () => {
		expect(parseNeonRegistration(recordedBody("registered"))).toEqual({
			identity: FIXTURE_IDENTITY,
			postgresGranted: true,
		});
	});

	it("reports Postgres as absent unless Neon granted it", () => {
		for (const capabilities of [
			[],
			[{ capability: "postgres", granted: false, reason: "requires_claim" }],
			[{ capability: "auth", granted: true }],
		])
			expect(
				parseNeonRegistration(
					changed(recordedBody("registered"), { capabilities }),
				).postgresGranted,
			).toBe(false);
	});

	it("reads the connection string of an unclaimed project", () => {
		const observed = parseNeonCredentials(recordedBody("credentials"));
		expect(observed.projectId).toBe(FIXTURE_IDENTITY.projectId);
		expect(observed.status).toBe("unclaimed");
		expect(observed.expiresAtIso).toBe("2026-12-29T12:00:00.000Z");
	});

	it("fails closed on an unknown claim state", () => {
		expect(parseNeonClaimProgress(recordedBody("reconciled"))).toBe(
			"reconciled",
		);
		expect(() => parseNeonClaimProgress('{"state":"paused"}')).toThrow(
			expect.objectContaining(contractChange),
		);
	});

	it("rejects the documented error envelope as a success body", () => {
		expect(() => parseNeonRegistration(recordedBody("missingSource"))).toThrow(
			expect.objectContaining(contractChange),
		);
	});

	it("dates a claim link from the request and accepts only Neon's claim page", () => {
		const body = recordedBody("claimCode");
		expect(parseNeonClaimCode(body, FIXTURE_NOW_MS)).toEqual({
			claimUrl: "https://claimable.neon.tech/claim?user_code=ABCD-2345",
			expiresAtMs: FIXTURE_NOW_MS + 15 * 60_000,
			pollIntervalMs: 5_000,
		});
		for (const verification_uri_complete of [
			"https://claimable.neon.tech.attacker.example/claim?user_code=x",
			"http://claimable.neon.tech/claim?user_code=x",
			"https://user:pass@claimable.neon.tech/claim?user_code=x",
			"https://claimable.neon.tech/other?user_code=x",
			"not a url",
		])
			expect(() =>
				parseNeonClaimCode(
					changed(body, { verification_uri_complete }),
					FIXTURE_NOW_MS,
				),
			).toThrow(/official claim page/u);
	});

	it("restores a saved identity and refuses a damaged one", () => {
		const saved = serializeNeonIdentity(FIXTURE_IDENTITY);
		expect(parseNeonIdentity(saved)).toEqual(FIXTURE_IDENTITY);
		for (const damaged of [
			"[]",
			changed(saved, { projectId: "../../admin" }),
			changed(saved, { identityAssertion: "a b" }),
			changed(saved, { expiresAtMs: "soon" }),
		])
			expect(() => parseNeonIdentity(damaged)).toThrow(NeonProviderError);
	});

	it("never echoes a connection string from an unparseable body", () => {
		let caught: Error | undefined;
		try {
			parseNeonCredentials(
				JSON.stringify(
					"postgresql://neondb_owner:hunter2@ep-fake-000000.us-east-2.aws.neon.tech/db",
				),
			);
		} catch (error) {
			if (error instanceof Error) caught = error;
		}
		expect(caught).toBeInstanceOf(NeonProviderError);
		expect(JSON.stringify(caught)).not.toContain("hunter2");
	});
});
