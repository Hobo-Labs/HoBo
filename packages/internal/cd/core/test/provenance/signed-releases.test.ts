import { create } from "@bufbuild/protobuf";
import type { JsonObject, TransportRequest } from "@hobo/core";
import { CueConstraintError } from "@hobo/core/cue";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	ArtifactRefSchema,
	AssemblyRule,
	BuildManifestRecordSchema,
	BuildOrigin,
	BuildSourceRecordSchema,
	DiscoveredArtifactRecordSchema,
	ProvenanceRefSchema,
	SelectionStrategy,
	SubscriptionKind,
} from "../../src/_generated/cd_pb.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";
import { createStoreOver } from "../../src/artifacts/store.js";
import { createArtifactVerifier } from "../../src/artifacts/verifier.js";
import { createBuildLedger } from "../../src/builds/index.js";
import {
	BUILD_MANIFEST_SCHEMA,
	CD_EVENTS,
	CD_STREAMS,
} from "../../src/events.js";
import type { BuildId, SubscriptionDriver } from "../../src/ports.js";
import {
	createProvenanceVerifier,
	createSignedReleases,
	parseSignedReleasePolicy,
	type SignedReleaseRule,
} from "../../src/provenance/index.js";
import {
	createBuildSources,
	createHttpIndexDriver,
	discoveryOutcome,
} from "../../src/sources/index.js";
import { refuse } from "../../src/sources/reasons.js";
import type { SourceResolutionPort } from "../../src/sources/resolution.js";
import {
	actionsAttestBundle,
	actionsAttestStatement,
	type BundleOptions,
	createTestTrustRoot,
	GITHUB_ISSUER,
} from "../../src/testing/sigstore.js";
import {
	clock,
	context,
	digestOf,
	FakeAuthorizer,
	json,
	MemoryEventStore,
	RecordingTelemetry,
	StaticCredentials,
	TENANT,
} from "../../src/testing/sources/support.js";

const RELEASE = "hobo-ci-worker-release";
const INDEX_NAME = `index.${RELEASE}.json`;
const BASE = "https://releases.example.com/runner/";
const INDEX = `${BASE}${INDEX_NAME}`;
const SIGNATURE = `${INDEX}.sigstore.json`;
const WORKFLOW =
	"https://github.com/acme/api/.github/workflows/release.yml@refs/heads/main";
const V1 = "release-20261226000000-v000000000001";
const V2 = "release-20261226010000-v000000000002";

const root = createTestTrustRoot();
const time = clock();

const POLICY = {
	builderIds: [WORKFLOW],
	signerIdentities: [WORKFLOW],
	sigstore: { trustedRoot: root.trustedRoot, issuers: [GITHUB_ISSUER] },
};

function rule(overrides: JsonObject = {}): SignedReleaseRule {
	return {
		artifacts: [RELEASE],
		policy: parseSignedReleasePolicy({ ...POLICY, ...overrides }),
	};
}

const entry = (version: string) => ({
	version,
	url: `${BASE}${digestOf(version).slice(7)}.mjs`,
	digest: digestOf(version),
	size: version.length,
	mediaType: "text/javascript",
});

type Files = Record<string, string>;

function publish(
	versions: readonly string[],
	options: Partial<BundleOptions> &
		Readonly<{
			builder?: string;
			signingRoot?: typeof root;
			author?: string;
			createdAt?: string;
		}> = {},
) {
	const { author, createdAt } = options;
	const index = json({
		author,
		items: versions.map((version) => ({ ...entry(version), createdAt })),
	});
	const newest = versions.at(-1) ?? "";
	const statement = actionsAttestStatement(
		[
			{
				name: `${digestOf(newest).slice(7)}.mjs`,
				sha256: digestOf(newest).slice(7),
			},
			{ name: INDEX_NAME, sha256: digestOf(index).slice(7) },
		],
		options.builder ?? WORKFLOW,
	);
	return {
		[INDEX]: index,
		[SIGNATURE]: json(
			actionsAttestBundle(options.signingRoot ?? root, {
				statement,
				signedAtMs: time.now(),
				san: WORKFLOW,
				...options,
			}),
		),
	};
}

function station(
	files: Files,
	signedRule: SignedReleaseRule | null = rule(),
	store = new MemoryEventStore(),
	selection = SelectionStrategy.LEXICAL,
	download?: { ready: boolean },
	ci = false,
) {
	const http = async (request: TransportRequest) => {
		const body = files[request.url];
		return {
			status: body === undefined ? 404 : 200,
			headers: {},
			body: body ?? "",
		};
	};
	const base = { store, tenant: TENANT, now: time.now, http };
	const signed = signedRule
		? { signedReleases: createSignedReleases(base, signedRule) }
		: undefined;
	const artifacts = createStoreOver(createMemoryBackend(), base);
	const ledger = createBuildLedger({
		...base,
		...signed,
		telemetry: new RecordingTelemetry(),
		artifacts: createArtifactVerifier({ ...base, ...signed, artifacts }),
	});
	const index = createHttpIndexDriver({ http });
	const resolution: SourceResolutionPort = {
		lookup: async ({ artifact }) =>
			artifact.artifact
				? { ok: true, value: artifact.artifact }
				: refuse("SOURCE_UNSUPPORTED", "no artifact", "add one"),
		evidence: async () => ({ ok: true, value: [digestOf("evidence")] }),
		stream: async ({ artifact }) =>
			download?.ready
				? {
						ok: true,
						value: {
							origin: "https://releases.example.com",
							body: new Blob([artifact.version]).stream(),
						},
					}
				: refuse("SOURCE_PENDING", "the host answered 503", "retry"),
	};
	const ciDriver: SubscriptionDriver = {
		kind: SubscriptionKind.HOBO_CI,
		discover: async () => ({
			ok: true,
			value: {
				artifacts: [
					create(DiscoveredArtifactRecordSchema, {
						version: "ci-1",
						artifact: {
							name: "site",
							kind: ArtifactKind.STATIC_ASSETS,
							digest: digestOf("site"),
							coordinate: "https://releases.example.com/site.tgz",
							ecosystem: "http",
						},
					}),
				],
				cursor: "",
			},
		}),
	};
	const sources = createBuildSources({
		...base,
		...signed,
		ledger,
		...(download && {
			resolution: {
				tenant: TENANT,
				artifacts,
				authorize: async () => true,
				allowsOrigin: () => true,
			},
			resolutionJitter: false,
		}),
		drivers: [download ? { ...index, resolution } : index, ciDriver],
		provenance: createProvenanceVerifier({ ...base, trustPolicy: {} }),
		authorizer: new FakeAuthorizer(),
		webhookSecrets: new StaticCredentials({}),
	});
	const ctx = context(time.now);
	return {
		store,
		ledger,
		sources,
		artifacts,
		ctx,
		async poll() {
			const defined = await sources.define(
				create(BuildSourceRecordSchema, {
					schemaVersion: "hobo.cd.source/v1",
					name: "runner",
					bindle: "runner",
					assembly: AssemblyRule.INDEPENDENT,
					subscriptions: [
						{
							name: RELEASE,
							artifactName: RELEASE,
							kind: SubscriptionKind.HTTP_INDEX,
							locator: INDEX,
							selection,
							artifactKind: ArtifactKind.FUNCTION_BUNDLE,
						},
						...(ci
							? [
									{
										name: "site",
										artifactName: "site",
										kind: SubscriptionKind.HOBO_CI,
										locator: "acme/site",
										selection: SelectionStrategy.NEWEST_BUILD,
										artifactKind: ArtifactKind.STATIC_ASSETS,
									},
								]
							: []),
					],
				}),
				ctx,
			);
			if (!defined.ok) throw new Error(json(defined.reasons));
			return sources.poll("runner", ctx);
		},
		outcomes: () =>
			store
				.events(CD_STREAMS.source("runner"))
				.filter((event) => event.type === CD_EVENTS.SourceArtifactDiscovered)
				.map((event) => {
					const { outcome, reasons } = discoveryOutcome(event);
					return [outcome, ...reasons.map((item) => item.code)];
				}),
	};
}

const manifest = (verified = false) =>
	create(BuildManifestRecordSchema, {
		schemaVersion: BUILD_MANIFEST_SCHEMA,
		bindle: "runner",
		declarationHash: digestOf("declaration"),
		artifacts: [
			create(ArtifactRefSchema, {
				name: RELEASE,
				kind: ArtifactKind.FUNCTION_BUNDLE,
				digest: digestOf(V1),
				coordinate: entry(V1).url,
				ecosystem: "http",
			}),
		],
		provenance: [
			create(ProvenanceRefSchema, {
				statementDigest: digestOf("statement"),
				predicateType: "https://slsa.dev/provenance/v1",
				builderId: WORKFLOW,
				signerIdentity: WORKFLOW,
				issuer: GITHUB_ISSUER,
				verifier: "sigstore",
				subjectDigests: [digestOf(V1)],
				verified,
			}),
		],
	});

describe("signed releases", () => {
	it("records a release its workflow signed, without a stored copy of the bytes", async () => {
		const s = station(publish([V1]));
		const polled = await s.poll();
		if (!polled.ok) throw new Error(json(polled.reasons));
		const [build] = polled.value;
		expect(build?.manifest?.artifacts[0]?.digest).toBe(digestOf(V1));
		expect(build?.manifest?.provenance[0]).toMatchObject({
			signerIdentity: WORKFLOW,
			verified: true,
		});
		expect(await s.ledger.isUsable((build?.buildId ?? "") as BuildId)).toBe(
			true,
		);
	});

	const workflow = (path: string) => `https://github.com/${path}`;
	it.each([
		[
			"a signature that is not a bundle",
			{ ...publish([V1]), [SIGNATURE]: "{}" },
			"provenance-bundle-invalid",
		],
		[
			"another workflow",
			publish([V1], {
				san: workflow("acme/api/.github/workflows/ci.yml@refs/heads/main"),
			}),
			"provenance-signer-untrusted",
		],
		[
			"another branch",
			publish([V1], {
				san: workflow("acme/api/.github/workflows/release.yml@refs/heads/dev"),
			}),
			"provenance-signer-untrusted",
		],
		[
			"another repository",
			publish([V1], {
				san: workflow("evil/api/.github/workflows/release.yml@refs/heads/main"),
			}),
			"provenance-signer-untrusted",
		],
		[
			"another issuer",
			publish([V1], { issuer: "https://issuer.example" }),
			"provenance-issuer-untrusted",
		],
		[
			"another builder",
			publish([V1], { builder: "https://builder.example" }),
			"provenance-builder-untrusted",
		],
		[
			"another Sigstore root",
			publish([V1], { signingRoot: createTestTrustRoot() }),
			"provenance-signature-invalid",
		],
	])("refuses a release with %s", async (_name, files, code) => {
		const s = station(files);
		expect(await s.poll()).toEqual({ ok: true, value: [] });
		expect(s.outcomes()).toEqual([
			["skipped", "source-provenance-rejected", code],
		]);
		expect(await s.ledger.list()).toEqual([]);
	});

	it("refuses a release while no signature is beside its index, and accepts it once there is", async () => {
		const signed = publish([V1]);
		const files = { [INDEX]: signed[INDEX] ?? "" };
		const s = station(files);
		expect(await s.poll()).toMatchObject({
			ok: false,
			reasons: [{ code: "source-provenance-missing" }],
		});
		expect(s.outcomes()).toEqual([]);
		Object.assign(files, signed);
		expect(await s.poll()).toMatchObject({ ok: true, value: [{}] });
	});

	it("reads a signed index through a UTF-8 or a byte transport", async () => {
		const files = publish([V1], { author: "José" });
		expect(await station(files).poll()).toMatchObject({
			ok: true,
			value: [{}],
		});
		const raw = Object.fromEntries(
			Object.entries(files).map(([url, body]) => [
				url,
				Buffer.from(body).toString("latin1"),
			]),
		);
		expect(await station(raw).poll()).toMatchObject({ ok: true, value: [{}] });
	});

	it("refuses fields that differ from the signed index", async () => {
		const signed = publish([V1]);
		const files = { ...signed };
		let reads = 0;
		Object.defineProperty(files, INDEX, {
			get: () => {
				reads += 1;
				return reads === 1
					? (signed[INDEX] ?? "").replace(
							'"size"',
							`"commit":"${"a".repeat(40)}","size"`,
						)
					: signed[INDEX];
			},
		});
		const s = station(files);
		expect(await s.poll()).toMatchObject({
			ok: false,
			reasons: [{ message: expect.stringContaining("as it was discovered") }],
		});
		expect(await s.ledger.list()).toEqual([]);
	});

	it("refuses to order a signed index by an unsigned date", async () => {
		const files = publish([V1], { createdAt: "2026-12-26T00:00:00Z" });
		const s = station(files, rule(), undefined, SelectionStrategy.NEWEST_BUILD);
		expect(await s.poll()).toMatchObject({
			ok: false,
			reasons: [{ remediation: expect.stringContaining("SEMVER") }],
		});
	});

	it("records a signed release assembled with a CI output", async () => {
		const s = station(
			publish([V1]),
			rule(),
			undefined,
			undefined,
			undefined,
			true,
		);
		await s.artifacts.put(
			new TextEncoder().encode("site"),
			{
				name: "site",
				kind: ArtifactKind.STATIC_ASSETS,
				mediaType: "application/gzip",
			},
			s.ctx,
		);
		expect(await s.poll()).toMatchObject({
			ok: true,
			value: [{ origin: BuildOrigin.SOURCE_DISCOVERY }],
		});
	});

	it("keeps retrying the download of a release a new rule accepts", async () => {
		const files = publish([V1]);
		const before = station(files, rule({ signerIdentities: ["other"] }));
		await before.poll();
		const download = { ready: false };
		const s = station(files, rule(), before.store, undefined, download);
		await s.poll();
		await s.poll();
		expect(s.outcomes()).toHaveLength(1);
		download.ready = true;
		time.advance(5_000);
		expect(await s.poll()).toMatchObject({ ok: true, value: [{}] });
	});

	it("discovers the next release when one waiting on its download leaves the index", async () => {
		const files = publish([V1]);
		const download = { ready: false };
		const s = station(files, rule(), undefined, undefined, download);
		await s.poll();
		Object.assign(files, publish([V2]));
		download.ready = true;
		time.advance(5_000);
		const polled = await s.poll();
		expect(polled).toMatchObject({
			ok: true,
			value: [{ manifest: { artifacts: [{ digest: digestOf(V2) }] } }],
		});
	});

	it("refuses a changed index and accepts it once the signed one is served", async () => {
		const signed = publish([V1]);
		const files = {
			...signed,
			[INDEX]: (signed[INDEX] ?? "").replaceAll(
				digestOf(V1).slice(7),
				digestOf("tampered").slice(7),
			),
		};
		const s = station(files);
		expect(await s.poll()).toMatchObject({
			ok: false,
			reasons: [
				{
					code: "source-upstream-invalid",
					message: expect.stringContaining("not the one its signature covers"),
				},
			],
		});
		expect(s.outcomes()).toEqual([]);
		files[INDEX] = signed[INDEX] ?? "";
		expect(await s.poll()).toMatchObject({ ok: true, value: [{}] });
	});

	it("accepts after an upgrade a version refused only because no rule was configured", async () => {
		const files = publish([V1]);
		const before = station(files, null);
		expect(await before.poll()).toEqual({ ok: true, value: [] });
		expect(before.outcomes()[0]).toContain("artifact-unverifiable");
		expect(await before.poll()).toEqual({ ok: true, value: [] });

		const after = station(files, rule(), before.store);
		expect(await after.poll()).toMatchObject({ ok: true, value: [{}] });
		expect(after.outcomes().at(-1)).toEqual(["recorded"]);
		await after.poll();
		expect(after.outcomes()).toHaveLength(2);
	});

	it("judges a refused version once per rule and never goes back behind a newer one", async () => {
		const files = publish([V1], { signingRoot: createTestTrustRoot() });
		const s = station(files);
		await s.poll();
		await s.poll();
		expect(s.outcomes()).toHaveLength(1);

		Object.assign(files, publish([V1, V2]));
		await s.poll();
		expect(s.outcomes().at(-1)).toEqual(["recorded"]);
		const rerooted = station(
			files,
			rule({ builderIds: [WORKFLOW, "other"] }),
			s.store,
		);
		await rerooted.poll();
		expect(rerooted.outcomes()).toHaveLength(2);
	});

	it.each([
		["a manifest", BuildOrigin.MANIFEST, false],
		["a manifest that claims a checked signature", BuildOrigin.MANIFEST, true],
		[
			"an attestation checked under another policy",
			BuildOrigin.ATTESTATION,
			true,
		],
		["discovery without a signature", BuildOrigin.SOURCE_DISCOVERY, false],
	])(
		"refuses a release recorded from %s, even with its bytes stored",
		async (_name, origin, verified) => {
			const s = station({});
			await s.artifacts.put(
				new TextEncoder().encode(V1),
				{
					name: RELEASE,
					kind: ArtifactKind.FUNCTION_BUNDLE,
					mediaType: "text/javascript",
				},
				s.ctx,
			);
			expect(
				await s.ledger.record({ manifest: manifest(verified), origin }, s.ctx),
			).toMatchObject({
				ok: false,
				reasons: [{ code: "build-release-untrusted" }],
			});
		},
	);

	it("stops a build recorded before the rule from being promoted or rolled back to", async () => {
		const before = station({}, null);
		await before.artifacts.put(
			new TextEncoder().encode(V1),
			{
				name: RELEASE,
				kind: ArtifactKind.FUNCTION_BUNDLE,
				mediaType: "text/javascript",
			},
			before.ctx,
		);
		const recorded = await before.ledger.record(
			{ manifest: manifest(), origin: BuildOrigin.MANIFEST },
			before.ctx,
		);
		if (!recorded.ok) throw new Error(json(recorded.reasons));
		const id = recorded.value.buildId as BuildId;
		expect(await before.ledger.isUsable(id)).toBe(true);
		const after = station({}, rule(), before.store);
		expect(await after.ledger.isUsable(id)).toBe(false);
	});

	it.each([
		["empty", {}],
		["without signers", { ...POLICY, signerIdentities: [] }],
		["without builders", { ...POLICY, builderIds: [] }],
		["without a root", { ...POLICY, sigstore: { issuers: [GITHUB_ISSUER] } }],
		["with another kind of trust", { ...POLICY, hoboJwt: {} }],
	])("refuses a policy %s", (_name, policy) => {
		expect(() => parseSignedReleasePolicy(policy)).toThrow(CueConstraintError);
	});

	it("refuses a rule that names no artifact", () => {
		expect(() => station({}, { ...rule(), artifacts: [] })).toThrow(
			"provenance-trust-policy-invalid",
		);
	});
});
