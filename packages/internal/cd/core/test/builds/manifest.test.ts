import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	ArtifactRefSchema,
	BuildSubject,
} from "../../src/_generated/cd_pb.js";
import {
	ALIAS_ADJECTIVES,
	ALIAS_NOUNS,
	BUILD_REASON,
	BuildManifestError,
	buildAlias,
	buildIdentity,
	parseBuildManifest,
	writeBuildManifest,
} from "../../src/builds/index.js";
import { BUILD_MANIFEST_SCHEMA } from "../../src/events.js";
import { artifact, manifest } from "./builders.js";
import { digestOf } from "./fakes.js";

function parsed(input: Parameters<typeof parseBuildManifest>[0]) {
	const outcome = parseBuildManifest(input);
	if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
	return outcome.value;
}

function codes(input: Parameters<typeof parseBuildManifest>[0]): string[] {
	const outcome = parseBuildManifest(input);
	return outcome.ok ? [] : outcome.reasons.map((reason) => reason.code);
}

describe("Build identity (D2)", () => {
	it("identical manifests give identical ids and aliases", () => {
		const a = buildIdentity(parsed(manifest()));
		const b = buildIdentity(parsed(manifest()));
		expect(a).toEqual(b);
		expect(a.buildId).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(a.alias).toMatch(/^[a-z]+-[a-z]+$/);
		expect(buildAlias(a.buildId)).toBe(a.alias);
	});

	it("alias word lists are unique lowercase words and malformed ids are rejected", () => {
		for (const list of [ALIAS_ADJECTIVES, ALIAS_NOUNS]) {
			expect(new Set(list).size).toBe(list.length);
			expect(list.length).toBeGreaterThanOrEqual(250);
			for (const word of list) expect(word).toMatch(/^[a-z]+$/);
		}
		expect(() => buildAlias("sha256:xyz")).toThrow(TypeError);
	});

	it("artifact order, coordinates, labels, source and provenance do not change the id", () => {
		const base = buildIdentity(parsed(manifest()));
		const reordered = buildIdentity(
			parsed(manifest({ artifacts: [artifact("web"), artifact("api")] })),
		);
		const mirrored = buildIdentity(
			parsed(
				manifest({
					artifacts: [
						artifact("api", "api", "oci://mirror.local/api"),
						artifact("web", "web", "oci://mirror.local/web"),
					],
					labels: { other: "x" },
					provenance: [],
				}),
			),
		);
		expect(reordered.buildId).toBe(base.buildId);
		expect(mirrored.buildId).toBe(base.buildId);
	});

	it("a config-only change (new declaration hash, same artifacts) is a new build", () => {
		const base = buildIdentity(parsed(manifest()));
		const config = buildIdentity(
			parsed(manifest({ declarationHash: digestOf("shop-declaration-v2") })),
		);
		expect(config.buildId).not.toBe(base.buildId);
	});

	it("different artifact bytes give a different id", () => {
		const base = buildIdentity(parsed(manifest()));
		const rebuilt = buildIdentity(
			parsed(
				manifest({ artifacts: [artifact("api", "api-2"), artifact("web")] }),
			),
		);
		expect(rebuilt.buildId).not.toBe(base.buildId);
	});

	it("UNSPECIFIED subject reads as BINDLE and gives the same id", () => {
		const explicit = buildIdentity(
			parsed(manifest({ subject: BuildSubject.BINDLE })),
		);
		const implicit = parsed(manifest({ subject: BuildSubject.UNSPECIFIED }));
		expect(implicit.subject).toBe(BuildSubject.BINDLE);
		expect(buildIdentity(implicit).buildId).toBe(explicit.buildId);
	});

	it("a RAIL subject carries no artifacts and is distinct from a Bindle with the same hash", () => {
		const rail = parsed(
			manifest({
				bindle: "rail-eu",
				subject: BuildSubject.RAIL,
				artifacts: [],
				provenance: [],
			}),
		);
		const bindle = parsed(
			manifest({ bindle: "rail-eu", artifacts: [], provenance: [] }),
		);
		expect(buildIdentity(rail).buildId).not.toBe(buildIdentity(bindle).buildId);
	});
});

describe("hobo.cd.build-manifest/v1 parse boundary", () => {
	it("round-trips through writeBuildManifest byte for byte", () => {
		const record = parsed(
			manifest({ artifacts: [artifact("web"), artifact("api")] }),
		);
		const bytes = writeBuildManifest(record);
		const again = parsed(bytes);
		expect(again).toEqual(record);
		expect(writeBuildManifest(again)).toEqual(bytes);
		const text = new TextDecoder().decode(bytes);
		expect(JSON.parse(text).schemaVersion).toBe(BUILD_MANIFEST_SCHEMA);
		expect(text.indexOf('"api"')).toBeLessThan(text.indexOf('"web"'));
	});

	it("parses a JSON string and refuses malformed JSON with a typed reason", () => {
		expect(
			parsed(new TextDecoder().decode(writeBuildManifest(parsed(manifest()))))
				.bindle,
		).toBe("shop");
		expect(codes("{not json")).toEqual([BUILD_REASON.manifestInvalid]);
	});

	it("refuses unknown fields rather than dropping them", () => {
		const text = new TextDecoder().decode(
			writeBuildManifest(parsed(manifest())),
		);
		const tampered = JSON.stringify(
			Object.assign(Object.create(null), JSON.parse(text), { deployNow: true }),
		);
		expect(codes(tampered)).toEqual([BUILD_REASON.manifestInvalid]);
	});

	it.each([
		["schema version", { schemaVersion: "hobo.build-manifest/v0" }],
		["bindle", { bindle: "Shop With Spaces" }],
		["declaration hash", { declarationHash: "sha256:abc" }],
	])("refuses an invalid %s with remediation", (_name, overrides) => {
		const outcome = parseBuildManifest(manifest(overrides));
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.reasons[0]?.code).toBe(BUILD_REASON.manifestInvalid);
		expect(outcome.reasons[0]?.remediation).not.toBe("");
	});

	it("refuses malformed digests, unspecified kinds and duplicate names per artifact", () => {
		const bad = manifest({
			artifacts: [
				create(ArtifactRefSchema, {
					name: "api",
					kind: ArtifactKind.WASM_COMPONENT,
					digest: "sha256:XYZ",
					coordinate: "store://api",
				}),
				create(ArtifactRefSchema, {
					name: "web",
					kind: ArtifactKind.UNSPECIFIED,
					digest: digestOf("w"),
					coordinate: "store://web",
				}),
				artifact("web"),
			],
		});
		const outcome = parseBuildManifest(bad);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.reasons.map((reason) => reason.subject)).toEqual([
			"artifacts[0].digest",
			"artifacts[1].kind",
			"artifacts[2].name",
		]);
	});

	it("refuses a RAIL manifest that carries artifacts", () => {
		expect(codes(manifest({ subject: BuildSubject.RAIL }))).toEqual([
			BUILD_REASON.manifestInvalid,
		]);
	});

	it("refuses credentials in a coordinate or label (secret-free records, I9)", () => {
		expect(
			codes(
				manifest({
					artifacts: [
						artifact(
							"api",
							"api",
							"https://bot:hunter2@registry.example.com/api",
						),
					],
				}),
			),
		).toEqual([BUILD_REASON.secretInRecord]);
		expect(
			codes(
				manifest({
					labels: { token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
				}),
			),
		).toEqual([BUILD_REASON.secretInRecord]);
	});

	it("writeBuildManifest throws a typed error carrying the reasons", () => {
		expect(() => writeBuildManifest(manifest({ bindle: "" }))).toThrow(
			BuildManifestError,
		);
		try {
			writeBuildManifest(manifest({ bindle: "" }));
		} catch (error) {
			expect(
				error instanceof BuildManifestError && error.reasons[0]?.code,
			).toBe(BUILD_REASON.manifestInvalid);
		}
	});
});
