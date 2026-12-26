import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseProfileDefinition,
	type ResourceDefinitionSemantics,
	toSelectionCandidate,
} from "@hobo/control-plane";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import {
	type PackSemanticsOptions,
	parsePackManifest,
	toPackResourceSemantics,
	toPackSelectionCandidate,
	verifyPackManifest,
} from "../../src/index.js";
import { FIXTURE_ANCHORS, fixtureManifest, stubVerifier } from "../harness.js";

const OPTIONS = {
	definitionId: "hobo.pack.example-oci/v1",
	providerId: "yard.local",
	compilerRef: "hobo.compiler.pack-oci/v1",
	executorRef: "hobo.executor.pack-oci/v1",
	permissionProfileRef: "hobo.permission.pack-container/v1",
	bootstrapStrategyRef: "hobo.bootstrap.pack-container/v1",
	trustEvidenceRef: "hobo.trust.pack-signature/v1",
	evidenceExpiresAtMs: 4_000_000_000_000,
	evidenceSignatureValid: true,
	structuredCapabilities: { maxConnections: 100 },
} satisfies PackSemanticsOptions;

function verifiedPack(ownership: "yard-owned" | "migrate-on-claim") {
	return verifyPackManifest({
		manifest: parsePackManifest(
			fixtureManifest((draft) => ({ ...draft, ownership })),
		),
		verifier: stubVerifier("valid"),
		anchors: FIXTURE_ANCHORS,
		requestedArchitecture: "linux/amd64",
	});
}

const packs = {
	"Resource semantics of a yard-owned pack": verifiedPack("yard-owned"),
	"Resource semantics of a pack that migrates when claimed":
		verifiedPack("migrate-on-claim"),
};

const yardOwned = {
	schemaVersion: "hobo.resource-definition",
	productId: "pack.example.oci/v1",
	displayName: "Example pack",
	implementsProfiles: [
		{
			profileId: "kv.key-value/v1",
			versionRange: ">=1",
			realization: "pack",
			conformanceRef: "hobo.conformance/kv.key-value/v1#example@2026-08-08",
			conformance: "pass",
		},
	],
	runtimeModels: ["oci", "vm_iaas"],
	structuredCapabilities: {
		maxConnections: 100,
		packRealization: "pack",
		packId: "pack.example.oci/v1",
		packVersion: "1.0.0",
		imageDigestPinned: true,
		imageArchitectures: ["linux/amd64", "linux/arm64"],
		persistenceRequired: true,
		packOwnership: "yard-owned",
		managedProviderClaim: false,
	},
	placementConstraints: [],
	producesBindingProfiles: ["binding.redis-protocol/v1"],
	migrationProfiles: [],
	bootstrapStrategyRef: OPTIONS.bootstrapStrategyRef,
	claimStrategyRef: "hobo.pack-ownership.yard-owned/v1",
	compilerRef: OPTIONS.compilerRef,
	executorRef: OPTIONS.executorRef,
	permissionProfileRef: OPTIONS.permissionProfileRef,
	trustEvidenceRef: OPTIONS.trustEvidenceRef,
	sourceEvidenceRefs: ["https://example.test/docs"],
	remediation: [],
	providerClass: "verified-emerging",
	evidenceExpiresAtMs: OPTIONS.evidenceExpiresAtMs,
	evidenceSignatureValid: true,
	creatorAuthorityAfterClaim: "absent",
	claimAtomicity: "single-resource",
	claimActionCount: 0,
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "not-applicable",
	},
	supportsExport: true,
	supportsRotation: true,
	supportsRevocation: true,
	sponsorExposureMinorUnits: 0,
	secretCustodyAvailable: true,
} satisfies ResourceDefinitionSemantics;

const semantics = {
	"Resource semantics of a yard-owned pack": yardOwned,
	"Resource semantics of a pack that migrates when claimed": {
		...yardOwned,
		structuredCapabilities: {
			...yardOwned.structuredCapabilities,
			packOwnership: "migrate-on-claim",
		},
		claimStrategyRef: "hobo.pack-ownership.migrate-on-claim/v1",
		claimActionCount: 1,
		continuity: {
			endpoint: "rebound",
			data: "migrated",
			credentials: "rotated",
		},
	},
} satisfies Record<keyof typeof packs, ResourceDefinitionSemantics>;

it("verifies the pack semantics the control-plane catalog consumes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pack-semantics-pact-"));
	try {
		const provider = "@hobo/packs-framework";
		const pact = new Pact({
			consumer: "@hobo/control-plane",
			provider,
			dir,
			logLevel: "error",
		});
		for (const [description, content] of Object.entries(semantics))
			await pact
				.addAsynchronousInteraction()
				.expectsToReceive(description, (builder) =>
					builder.withJSONContent(content),
				)
				.executeTest(
					v4SynchronousBodyHandler((message) => {
						expect(message).toEqual(content);
						const definition = parseProfileDefinition({
							id: OPTIONS.definitionId,
							providerId: OPTIONS.providerId,
							port: "kv",
							features: [],
							regions: ["local"],
							specificity: 1,
							priority: 1,
							cost: {
								sku: "pack-container",
								unit: "hour",
								marginalPrice: "0.00",
							},
							satisfies: () => ({ kind: "full" }),
							semantics: Object.assign({}, content, message),
						});
						expect(
							Object.entries(packs)
								.filter(([name]) => name === description)
								.map(([, pack]) => toPackSelectionCandidate(pack, OPTIONS)),
						).toEqual([toSelectionCandidate(definition)]);
					}),
				);
		const files = (await readdir(dir, { recursive: true })).filter((file) =>
			file.endsWith(".json"),
		);
		expect(files).toHaveLength(1);
		await new MessageProviderPact({
			provider,
			logLevel: "error",
			pactUrls: files.map((file) => join(dir, file)),
			messageProviders: Object.fromEntries(
				Object.entries(packs).map(([description, pack]) => [
					description,
					() => toPackResourceSemantics(pack, OPTIONS),
				]),
			),
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
