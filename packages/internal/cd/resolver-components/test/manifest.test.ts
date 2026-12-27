import { CD_DEFAULTS } from "@hobo/cd-core";
import type { JsonObject } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { ResolverComponentError } from "../src/errors.js";
import {
	componentManifestDigest,
	parseComponentManifest,
} from "../src/manifest.js";
import { manifestJson } from "./fixtures.js";

function refusal(run: () => void): ResolverComponentError {
	try {
		run();
	} catch (error) {
		if (error instanceof ResolverComponentError) return error;
		throw error;
	}
	throw new Error("expected a refusal");
}

const API = { host: "api.acme.test" };
const SITE = { productId: "acme/site", slot: "web" };

const hosts = (count: number) =>
	Array.from({ length: count }, (_, index) =>
		index === 0 ? API : { host: `h${index}.acme.test` },
	);
const egressHost = (entry: JsonObject): JsonObject => ({
	egress: [entry.host === undefined ? { ...API, ...entry } : entry],
});
const resourceClass = (entry: JsonObject): JsonObject => ({
	classes: [{ ...SITE, ...entry }],
});

describe("component manifest (parse, don't validate)", () => {
	it("parses a valid manifest into a frozen derived type", () => {
		const manifest = parseComponentManifest(manifestJson());
		expect(manifest.id).toBe("acme-static");
		expect(manifest.classes[0]?.productId).toBe("acme/site");
		expect(manifest.classes[0]?.retainedFields).toEqual(["replicas"]);
		expect(manifest.limits).toEqual({
			memoryBytes: 1_048_576,
			callTimeoutMs: 5_000,
			fuel: 100_000_000,
		});
		expect(Object.isFrozen(manifest)).toBe(true);
		expect(Object.isFrozen(manifest.classes[0])).toBe(true);
	});

	it("defaults omitted limits to CD_DEFAULTS", () => {
		const { limits: _limits, ...rest } = manifestJson();
		const manifest = parseComponentManifest(rest);
		expect(manifest.limits).toEqual({
			memoryBytes: CD_DEFAULTS.componentMemoryBytes,
			callTimeoutMs: CD_DEFAULTS.componentCallTimeoutMs,
			fuel: CD_DEFAULTS.componentFuel,
		});
	});

	it("digests are independent of class, host and field order", () => {
		const a = parseComponentManifest(manifestJson());
		const b = parseComponentManifest(
			manifestJson({
				egress: [
					{ host: "upload.acme.test", pathPrefixes: ["/"] },
					{ host: "api.acme.test", pathPrefixes: ["/v1/"] },
				],
			}),
		);
		expect(componentManifestDigest(a)).toBe(componentManifestDigest(b));
		expect(componentManifestDigest(a)).toMatch(/^sha256:[0-9a-f]{64}$/u);
	});

	it("digests distinguish agent, conductor and both modes", () => {
		const digests = [
			["RECONCILER_MODE_RECORD_AGENT"],
			["RECONCILER_MODE_RECORD_CONDUCTOR"],
			["RECONCILER_MODE_RECORD_AGENT", "RECONCILER_MODE_RECORD_CONDUCTOR"],
		].map((modes) =>
			componentManifestDigest(parseComponentManifest(manifestJson({ modes }))),
		);
		expect(new Set(digests).size).toBe(3);
	});

	const malformed: readonly (readonly [string, JsonObject, RegExp])[] = [
		["a foreign schema", { schema: "hobo.other/v1" }, /schema must be/u],
		["a malformed id", { id: "Acme Static" }, /is not a component id/u],
		["a malformed version", { version: "1.2" }, /is not semver/u],
		["a malformed provider", { providerId: "Acme" }, /provider_id must be/u],
		["no modes", { modes: [] }, /at least one mode/u],
		[
			"an unspecified mode",
			{ modes: ["RECONCILER_MODE_RECORD_UNSPECIFIED"] },
			/only CONDUCTOR or AGENT/u,
		],
		[
			"a wildcard host",
			egressHost({ host: "*.acme.test" }),
			/exact lowercase/u,
		],
		[
			"an IP literal host",
			egressHost({ host: "10.0.0.5" }),
			/is an IP literal/u,
		],
		[
			"a host listed twice",
			{ egress: [{ host: "api.acme.test" }, { host: "api.acme.test" }] },
			/is listed twice/u,
		],
		...["0", "65536", "99999", "https"].map(
			(port) =>
				[
					`port ${port}`,
					egressHost({ ports: [port] }),
					/is not a port/u,
				] as const,
		),
		...["v1/", "/v1/../admin"].map(
			(prefix) =>
				[
					`path prefix ${prefix}`,
					egressHost({ pathPrefixes: [prefix] }),
					/must start with \/ and hold no \.\./u,
				] as const,
		),
		[
			"one host more than the cap",
			{ egress: hosts(CD_DEFAULTS.componentMaxAllowlistHosts + 1) },
			/the cap is/u,
		],
		[
			"memory above the CD_DEFAULTS cap",
			{ limits: { memoryBytes: "134217729" } },
			/limits\.memory_bytes .* exceeds/u,
		],
		[
			"timeout above the cap",
			{ limits: { callTimeoutMs: 30_001 } },
			/limits\.call_timeout_ms .* exceeds/u,
		],
		[
			"fuel above the cap",
			{ limits: { fuel: "1000000001" } },
			/limits\.fuel .* exceeds/u,
		],
		["a foreign world", { world: "wasi:http/proxy@0.2.0" }, /world .* is not/u],
		["a malformed wasm digest", { wasmDigest: "sha256:xyz" }, /wasm_digest/u],
		[
			"a credential host outside the egress allowlist",
			{ credential: { hosts: ["evil.example"] } },
			/may only travel to an allowlisted host/u,
		],
		[
			"a duplicate product",
			{
				classes: [
					{ productId: "acme/site", slot: "web" },
					{ productId: "acme/site", slot: "web" },
				],
			},
			/is declared twice/u,
		],
		[
			"a malformed product",
			resourceClass({ productId: "/site" }),
			/product_id/u,
		],
		[
			"an unknown slot",
			resourceClass({ slot: "nope" }),
			/slot .* is not one of/u,
		],
		["no classes", { classes: [] }, /at least one resource class/u],
		[
			"an unknown field",
			{ surprise: true },
			/not a ResolverComponentManifest/u,
		],
		[
			"local addresses without agent mode",
			egressHost({ localAddresses: ["10.0.0.5"] }),
			/only an agent-mode component may reach/u,
		],
		[
			"a credential-shaped retained field",
			resourceClass({ retainedFields: ["apiToken"] }),
			/retained_fields .* names credential material/u,
		],
		[
			"a malformed observed field",
			resourceClass({ observeFields: ["tls version"] }),
			/observe_fields .* is not a field path/u,
		],
		[
			"a malformed directive",
			resourceClass({ directives: ["force-delete"] }),
			/is not a parameter name/u,
		],
	];
	it.each(malformed)(
		"refuses %s for that reason",
		(_label, overrides, reason) => {
			const error = refusal(() =>
				parseComponentManifest(manifestJson(overrides)),
			);
			expect(error.componentCode).toBe("component.manifest-invalid");
			expect(error.message).toMatch(reason);
			expect(error.remediation).toMatch(/manifest/u);
		},
	);

	it("admits the last value inside each egress limit", () => {
		const { componentMaxAllowlistHosts: cap } = CD_DEFAULTS;
		expect(
			parseComponentManifest(manifestJson({ egress: hosts(cap) })).egress,
		).toHaveLength(cap);
		const [entry] = parseComponentManifest(
			manifestJson(egressHost({ ports: ["1", "65535"] })),
		).egress;
		expect(entry?.ports).toEqual(["1", "65535"]);
		expect(entry?.pathPrefixes).toEqual(["/"]);
	});

	it.each([
		["id", { id: "acme-other" }],
		["version", { version: "1.2.4" }],
		["wasm digest", { wasmDigest: `sha256:${"cd".repeat(32)}` }],
		["provider", { providerId: "other" }],
		["classes", resourceClass({ productId: "acme/other" })],
		["slot", resourceClass({ slot: "api" })],
		["retained fields", resourceClass({ retainedFields: ["region"] })],
		["observed fields", resourceClass({ observeFields: ["region"] })],
		["directives", resourceClass({ directives: ["region"] })],
		["egress host", { egress: [...hosts(1), { host: "other.acme.test" }] }],
		["egress port", egressHost({ ports: ["8443"] })],
		["egress path", egressHost({ pathPrefixes: ["/v2/"] })],
		["credential hosts", { credential: { hosts: [] } }],
		["memory limit", { limits: { memoryBytes: "1" } }],
		["timeout", { limits: { callTimeoutMs: 1 } }],
		["fuel", { limits: { fuel: "1" } }],
	])("binds the %s in the signed digest", (_label, change) => {
		const base = {
			classes: [{ productId: "acme/site", slot: "web" }],
			egress: hosts(1),
			limits: {},
		};
		expect(
			componentManifestDigest(
				parseComponentManifest(manifestJson({ ...base, ...change })),
			),
		).not.toBe(
			componentManifestDigest(parseComponentManifest(manifestJson(base))),
		);
	});

	it("binds the local addresses in the signed digest", () => {
		const digests = ["10.0.0.5", "10.0.0.6"].map((address) =>
			componentManifestDigest(
				parseComponentManifest(
					manifestJson({
						...egressHost({ localAddresses: [address] }),
						modes: ["RECONCILER_MODE_RECORD_AGENT"],
					}),
				),
			),
		);
		expect(new Set(digests).size).toBe(2);
	});

	it("admits local addresses in agent mode only", () => {
		const manifest = parseComponentManifest(
			manifestJson({
				egress: [{ host: "bridge.local", localAddresses: ["127.0.0.1"] }],
				credential: { hosts: [] },
				modes: ["RECONCILER_MODE_RECORD_AGENT"],
			}),
		);
		expect(manifest.egress[0]?.localAddresses).toEqual(["127.0.0.1"]);
	});
});
