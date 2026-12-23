import {
	createCapabilityProfileRegistry,
	DEFAULT_TRUST_POLICY,
	type SelectionCandidate,
	STANDARD_CAPABILITY_PROFILES,
	selectCapabilityImplementation,
} from "@hobo/manifest-profiles";
import { describe, expect, it } from "vitest";

import pact from "../contracts/pacts/postgres-conformance.pact.json" with {
	type: "json",
};
import {
	buildLibpqEnvironment,
	buildPgDumpArgv,
	type PgDumpSpec,
	type PostgresConformanceExecutor,
	PostgresDataError,
	postgres,
	runPostgresConformance,
} from "../src/index.js";

const NOW = Date.UTC(2026, 7, 8);

const [conformant, unexecuted, sqliteRejected, dumpPlanned, dumpRefused] =
	pact.interactions;

const passes: PostgresConformanceExecutor = async () => ({
	passed: true,
	detail: "satisfied",
});

const dumpSpec = (recorded: typeof dumpPlanned.request.body): PgDumpSpec => ({
	target: { ...recorded.target, sslMode: "require" },
	filePath: recorded.filePath,
	format: "custom",
});

const sqliteProduct = (profileId: string): SelectionCandidate => ({
	definitionId: "example.sqlite/v1",
	providerId: "example",
	implementsProfiles: [
		{
			profileId,
			versionRange: ">=1",
			realization: "native",
			conformanceRef: "hobo.conformance/data.sqlite/v1#example@2026-08-08",
			conformance: "pass",
		},
	],
	runtimeModels: ["paas"],
	structuredCapabilities: { transactions: true, constraints: true },
	producesBindingProfiles: [],
	migrationProfiles: [],
	providerClass: "established",
	evidenceExpiresAtMs: NOW + 1,
	evidenceSignatureValid: true,
	creatorAuthorityAfterClaim: "absent",
	claimAtomicity: "single-resource",
	claimActionCount: 1,
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "revoked",
	},
	supportsExport: true,
	supportsRotation: true,
	supportsRevocation: true,
	sponsorExposureMinorUnits: 0,
	hasRegisteredDriver: true,
	secretCustodyAvailable: true,
});

describe("postgres conformance pact", () => {
	it("replays every recorded interaction", () => {
		expect(pact.interactions).toHaveLength(5);
	});

	it(conformant.description, async () => {
		const { suiteRef, outcome, results, skipped } =
			await runPostgresConformance({
				advertised: conformant.request.body.advertised,
				executors: {
					sql: passes,
					binding: passes,
					process: passes,
					static: passes,
				},
				nowMs: NOW,
			});
		expect({
			suiteRef,
			outcome,
			results: results.map(({ caseId, capabilityKey, status }) => ({
				caseId,
				capabilityKey,
				status,
			})),
			skipped,
		}).toEqual(conformant.response.body);
	});

	it(unexecuted.description, async () => {
		const { suiteRef, outcome, results } = await runPostgresConformance({
			advertised: unexecuted.request.body.advertised,
			executors: {},
			nowMs: NOW,
		});
		expect({ suiteRef, outcome, results }).toEqual(unexecuted.response.body);
	});

	it(sqliteRejected.description, () => {
		const { requiredProfiles, candidateProfiles } = sqliteRejected.request.body;
		const requirement = postgres.database();
		expect(requirement.requiredProfiles).toEqual(requiredProfiles);

		const { winner, rejections } = selectCapabilityImplementation({
			requirement,
			registry: createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES),
			candidates: candidateProfiles.map(sqliteProduct),
			policy: DEFAULT_TRUST_POLICY,
			nowMs: NOW,
		});
		expect(winner).toBeUndefined();
		expect(rejections.map(({ code, detail }) => ({ code, detail }))).toEqual([
			sqliteRejected.response.body,
		]);
	});

	it(dumpPlanned.description, () => {
		const spec = dumpSpec(dumpPlanned.request.body);
		expect(spec).toEqual(dumpPlanned.request.body);
		const recorded = dumpPlanned.response.body;
		const argv = buildPgDumpArgv(spec);
		expect(argv).toEqual(recorded.argv);

		const [kind, variable] = recorded.credentialChannel.split(":");
		expect(kind).toBe("environment");
		const password = "synthetic-password";
		expect(
			buildLibpqEnvironment(spec.target, { kind: "environment", password }),
		).toMatchObject({ [String(variable)]: password });
		expect(argv.join(" ")).not.toContain(password);
	});

	it(dumpRefused.description, () => {
		const spec = dumpSpec(dumpRefused.request.body);
		expect(spec).toEqual(dumpRefused.request.body);
		expect(() => buildPgDumpArgv(spec)).toThrow(
			expect.objectContaining({
				name: PostgresDataError.name,
				code: dumpRefused.response.body.code,
			}),
		);
	});
});
