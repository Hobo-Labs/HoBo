import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createNetlifyLiveAdapter,
	NETLIFY_ANONYMOUS_LIFETIME_SOURCE,
	NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE,
	NETLIFY_EVIDENCE_CHECKED_AT,
	type NetlifyLiveAdapterOptions,
} from "@hobo/cloud-netlify";
import { providerEvidenceExpiresAtMs } from "@hobo/manifest-profiles";
import { DEFAULT_TRUST_REQUIREMENT, evaluateTrust } from "@hobo/manifest-trust";
import {
	type BindingProbeRequest,
	type BootstrapAttemptRequest,
	REFERENCE_ANONYMOUS_PORTS,
	UnsupportedCheckError,
} from "@hobo/testing-conformance/anonymous";
import { afterEach, describe, expect, it } from "vitest";
import {
	EVIDENCE_SIGNING_KEY,
	NETLIFY_OWNER_TOKEN,
} from "../src/owner-key-vault.js";
import {
	type ProviderEvidenceDeps,
	recordNetlifyEvidence,
} from "../src/provider-evidence.js";
import { loadTrustEvidence } from "../src/recipe-plane.js";
import { stationEvidenceVerifier } from "../src/trust-root.js";

const HOUR = 3_600_000;
const NOW = Date.parse(NETLIFY_EVIDENCE_CHECKED_AT) + 36 * HOUR;
const TOKEN = "FAKE-owner-token";

const homes: string[] = [];
afterEach(async () => {
	for (const home of homes.splice(0))
		await rm(home, { recursive: true, force: true });
});

function ed25519() {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	return {
		privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
	};
}

async function station(providerIds: readonly string[] = ["netlify"]) {
	const home = await mkdtemp(path.join(tmpdir(), "hobo-evidence-"));
	homes.push(home);
	const keys = ed25519();
	await mkdir(path.join(home, "trust-roots"));
	await writeFile(
		path.join(home, "trust-roots", "owner.json"),
		JSON.stringify({
			id: "owner",
			publicKeyPem: keys.publicKeyPem,
			providerIds,
		}),
	);
	return { home, keys };
}

function rehearsedAdapter(behaviour: {
	readonly created: string[];
	readonly leaks?: boolean;
	readonly stops?: boolean;
}) {
	return (options: NetlifyLiveAdapterOptions) => {
		const real = createNetlifyLiveAdapter(options);
		const absent = async (): Promise<never> => {
			throw new UnsupportedCheckError("Netlify has no such step");
		};
		const ports = {
			...real.ports,
			bootstrap: (request: BootstrapAttemptRequest) => {
				if (
					request.caseId === "bootstrap/proof-of-work-bounded" ||
					request.caseId === "bootstrap/expiry-comes-from-provider"
				)
					return absent();
				const { leaseExpiry: _, ...answer } =
					REFERENCE_ANONYMOUS_PORTS.bootstrap(request);
				return answer;
			},
			claim: REFERENCE_ANONYMOUS_PORTS.claim,
			binding: (request: BindingProbeRequest) =>
				request.step === "rotate"
					? absent()
					: REFERENCE_ANONYMOUS_PORTS.binding(request),
			migration: absent,
			provision: async (request: {
				readonly kind: string;
				readonly runTag: string;
				readonly sequence: number;
			}) => {
				if (
					request.sequence === 0 &&
					!(await options.owner.consent("Two test pages."))
				)
					throw new Error("the owner did not agree");
				const id = `site-${request.sequence}`;
				behaviour.created.push(id);
				if (behaviour.stops && request.sequence === 1)
					throw new Error("the deploy failed");
				return { id, kind: request.kind, runTag: request.runTag };
			},
			cleanup: async (handles: readonly { readonly id: string }[]) => {
				const attempted = handles.map(({ id }) => id);
				const leaked = behaviour.leaks ? attempted.slice(0, 1) : [];
				return {
					attempted,
					destroyed: attempted.filter((id) => !leaked.includes(id)),
					leaked,
					detail: "delete it in the Netlify dashboard",
				};
			},
			observeDocumentedLifetime: async () => ({
				source: "provider-documentation" as const,
				url: NETLIFY_ANONYMOUS_LIFETIME_SOURCE.url,
				checkedAt: NETLIFY_ANONYMOUS_LIFETIME_SOURCE.checkedAt,
				windowMs: HOUR,
				createdAtMs: NOW,
				lastSeenAtMs: NOW + HOUR - 60_000,
				goneAtMs: NOW + HOUR + 60_000,
			}),
		};
		return { ...real, ports };
	};
}

async function attest(
	input: {
		readonly deps?: ProviderEvidenceDeps;
		readonly answer?: string;
		readonly providerIds?: readonly string[];
		readonly behaviour?: { readonly leaks?: boolean; readonly stops?: boolean };
		readonly signingKey?: string;
	} = {},
) {
	const { home, keys } = await station(input.providerIds);
	const created: string[] = [];
	const told: string[] = [];
	let clock = NOW;
	const result = await recordNetlifyEvidence(home, {
		env: {},
		interactive: true,
		now: () => {
			clock += 1;
			return created.length === 2 ? clock + 2 * HOUR : clock;
		},
		ask: async () => input.answer ?? "publish",
		tell: (line) => void told.push(line),
		secret: (name) =>
			new Map([
				[EVIDENCE_SIGNING_KEY, input.signingKey ?? keys.privatePem],
				[NETLIFY_OWNER_TOKEN, TOKEN],
			]).get(name),
		adapter: rehearsedAdapter({ created, ...input.behaviour }),
		...input.deps,
	});
	return { home, keys, result, created, told };
}

const published = (home: string) =>
	readdir(path.join(home, "evidence")).catch(() => []);

describe("hobo attest netlify", () => {
	it("publishes evidence the station's own trust root and gate accept", async () => {
		const { home, keys, result } = await attest();
		expect(result).toMatchObject({ ok: true, code: "HOBO_ATTEST_PUBLISHED" });
		const [evidence] = await loadTrustEvidence(path.join(home, "evidence"));
		expect(
			evaluateTrust(
				evidence,
				DEFAULT_TRUST_REQUIREMENT,
				NOW + 3 * HOUR,
				await stationEvidenceVerifier(home),
				NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE,
			).selectable,
		).toBe(true);
		const written = JSON.stringify([evidence, result]);
		expect(written).not.toContain(TOKEN);
		expect(written).not.toContain(keys.privatePem.split("\n")[1]);
	});

	it.each([
		["without a terminal", { interactive: false }, "HOBO_ATTEST_OWNER_ABSENT"],
		[
			"once Netlify's pages need reading again",
			{ now: () => providerEvidenceExpiresAtMs(NETLIFY_EVIDENCE_CHECKED_AT) },
			"HOBO_ATTEST_SOURCES_EXPIRED",
		],
		[
			"without the owner's keys",
			{ secret: () => undefined },
			"HOBO_ATTEST_KEYS_MISSING",
		],
		["in CI", { env: { CI: "true" } }, "LIVE_LANE_REFUSED_IN_CI"],
	] as const)("creates nothing %s", async (_, deps, code) => {
		const { home, result, created } = await attest({ deps });
		expect(result).toMatchObject({ ok: false, code });
		expect(created).toEqual([]);
		expect(await published(home)).toEqual([]);
	});

	it("creates nothing until the owner types the word", async () => {
		const { result, created } = await attest({ answer: "yes" });
		expect(result).toMatchObject({ code: "HOBO_ATTEST_RUN_FAILED" });
		expect(created).toEqual([]);
	});

	it("creates nothing when the key is not trusted for Netlify", async () => {
		const other = await attest({ providerIds: ["vercel"] });
		expect(other.result.code).toBe("HOBO_ATTEST_KEY_NOT_TRUSTED");
		const stranger = await attest({ signingKey: ed25519().privatePem });
		expect(stranger.result.code).toBe("HOBO_ATTEST_KEY_NOT_TRUSTED");
		const broken = await attest({ signingKey: "not a key" });
		expect(broken.result.code).toBe("HOBO_ATTEST_SIGNING_KEY_INVALID");
		expect([...other.created, ...stranger.created, ...broken.created]).toEqual(
			[],
		);
	});

	it("publishes nothing and names the site when one is left behind", async () => {
		const { home, result } = await attest({ behaviour: { leaks: true } });
		expect(result).toMatchObject({ code: "HOBO_ATTEST_NOT_PROVEN" });
		expect(result.remediation?.join(" ")).toContain("site-0");
		expect(await published(home)).toEqual([]);
	});

	it("still names a leftover site when the run stops half way", async () => {
		const { home, result } = await attest({
			behaviour: { leaks: true, stops: true },
		});
		expect(result).toMatchObject({ code: "HOBO_ATTEST_RUN_FAILED" });
		expect(result.remediation?.join(" ")).toContain("site-0");
		expect(await published(home)).toEqual([]);
	});
});
