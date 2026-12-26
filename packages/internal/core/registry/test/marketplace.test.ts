import type { JsonObject, JsonValue } from "@hobo/core/json";
import { expect, it } from "vitest";
import {
	MarketplaceUnavailableError,
	type MarketplaceViewer,
	openMarketplace,
	parseMarketplaceTrust,
} from "../src/marketplace/index.js";
import {
	BUILDER,
	builtBy,
	digestOf,
	HOUR,
	listingOf,
	manifestOf,
	NOW,
	review,
	signer,
} from "./support/signed-registry.js";

const acme = signer("acme");
const globex = signer("globex");
const lab = signer("lab");
const forge = signer("forge");
const REF = { publisher: "acme", name: "kv-cache", version: "1.0.0" };
const DIGEST = digestOf(manifestOf("kv-cache"));
const LATER = { verifiedAt: NOW - HOUR, expiresAt: NOW + HOUR };
const VERIFIED = { status: "verified", expiresAt: NOW + HOUR };

const publisher = {
	id: "acme",
	name: "Acme Tools",
	tier: "verified",
	signing: acme.signing,
	builders: [{ id: BUILDER, signing: forge.signing }],
	identity: LATER,
};
const privatePublisher = {
	...publisher,
	id: "globex",
	name: "Globex Platform",
	tier: "enterprise-private",
	tenant: "t1",
	organization: "globex",
	signing: globex.signing,
};
const reviewer = {
	name: "HoBo Lab",
	kinds: ["conformance", "security-review"],
	signing: lab.signing,
};
const good = await listingOf("acme", acme, forge, lab);

function open(
	listings: JsonValue[],
	options: {
		publishers?: JsonObject[];
		viewer?: MarketplaceViewer;
		reports?: string[];
	} = {},
) {
	return openMarketplace({
		listings: async () => ({ schema: "hobo.registry.listings/v1", listings }),
		trust: parseMarketplaceTrust({
			publishers: options.publishers ?? [publisher, privatePublisher],
			reviewers: [reviewer],
		}),
		viewer: options.viewer ?? { tenant: "t1", organizations: ["acme"] },
		now: () => NOW * 1000,
		report: (problem) => options.reports?.push(problem),
	});
}

it("shows who published an entry and the evidence that makes it installable", async () => {
	expect(await open([good]).get(REF)).toEqual({
		publisher: { id: "acme", name: "Acme Tools", tier: "verified" },
		name: "kv-cache",
		version: "1.0.0",
		state: "installable",
		reasons: [],
		manifest: manifestOf("kv-cache"),
		digest: DIGEST,
		evidence: {
			identity: { ...VERIFIED, by: "the operator of this console" },
			provenance: { ...VERIFIED, by: BUILDER },
			conformance: { ...VERIFIED, by: "HoBo Lab" },
			securityReview: { ...VERIFIED, by: "HoBo Lab" },
		},
	});
});

it.each([
	{
		why: "changed contents",
		change: { manifest: { ...good.manifest, description: "changed" } },
		reason: "attested digest does not match the canonical manifest digest",
	},
	{
		why: "a broken signature",
		change: { attestation: `${good.attestation.slice(0, -8)}AAAAAAAA` },
		reason: "signature verification failed: JWT signature verification failed",
	},
	{
		why: "another publisher's signature",
		change: { attestation: await globex.sign(DIGEST) },
		reason: "signature verification failed: JWKS does not contain the JWT kid",
	},
	{
		why: "an expired signature over other contents",
		change: {
			attestation: await acme.sign(`sha256:${"0".repeat(64)}`, NOW - 1),
		},
		reason: "attested digest does not match the canonical manifest digest",
	},
	{
		why: "a build statement for other contents",
		change: { provenance: await builtBy(forge, `sha256:${"0".repeat(64)}`) },
		reason: expect.stringContaining("does not bind"),
	},
	{
		why: "contents that name another entry",
		change: { manifest: manifestOf("other") },
		reason:
			"the signed contents carry another name or version than the listing",
	},
	{
		why: "contents that hold terminal escapes",
		change: { manifest: { ...good.manifest, provider: "\u001b[2Jaws" } },
		reason: "the signed contents hold text that cannot be shown safely",
	},
	{
		why: "unreadable contents",
		change: { manifest: {} },
		reason: "name must be a non-empty string",
	},
])("refuses an entry with $why and says so", async ({ change, reason }) => {
	const entry = await open([{ ...good, ...change }]).get(REF);
	expect(entry).toEqual({
		publisher: { id: "acme", name: "Acme Tools", tier: "verified" },
		name: "kv-cache",
		version: "1.0.0",
		state: "refused",
		reasons: expect.arrayContaining([reason]),
	});
});

it("refuses a signature made with the publisher's keys by another identity", async () => {
	const signing = { ...acme.signing, subject: "spiffe://hobo/someone-else" };
	expect(
		await open([good], { publishers: [{ ...publisher, signing }] }).get(REF),
	).toMatchObject({
		state: "refused",
		reasons: ["the signature belongs to someone other than this publisher"],
	});
});

it("refuses a version the registry lists twice", async () => {
	expect(await open([good, good]).search({})).toMatchObject([
		{
			state: "refused",
			reasons: ["the registry lists this version more than once"],
		},
	]);
});

it.each([
	{
		why: "expired provenance",
		change: { attestation: await acme.sign(DIGEST, NOW) },
		evidence: { provenance: { status: "expired", expiredAt: NOW } },
	},
	{
		why: "no build statement",
		change: { provenance: undefined },
		evidence: { provenance: { status: "missing" } },
	},
	{
		why: "an unaccepted builder",
		change: {
			provenance: await builtBy(forge, DIGEST, {
				builder: "https://elsewhere.example/\u001b[2J",
			}),
		},
		evidence: {
			provenance: {
				status: "failed",
				reason: "It names a builder that is not accepted for this publisher.",
			},
		},
	},
	{
		why: "a build record its builder did not sign",
		change: { provenance: await builtBy(acme, DIGEST) },
		evidence: {
			provenance: {
				status: "failed",
				reason: "The builder it names did not sign this build record.",
			},
		},
	},
	{
		why: "a build record whose signature expired",
		change: { provenance: await builtBy(forge, DIGEST, { ends: NOW }) },
		evidence: { provenance: { status: "expired", expiredAt: NOW } },
	},
	{
		why: "no reviews",
		change: { evidence: [] },
		evidence: {
			conformance: { status: "missing" },
			securityReview: { status: "missing" },
		},
	},
	{
		why: "a review the publisher signed itself",
		change: {
			evidence: [await review(acme, { kind: "conformance", subject: DIGEST })],
		},
		evidence: { conformance: { status: "missing" } },
	},
	{
		why: "a review of another version",
		change: {
			evidence: [
				await review(lab, {
					kind: "conformance",
					subject: `sha256:${"0".repeat(64)}`,
				}),
			],
		},
		evidence: { conformance: { status: "missing" } },
	},
	{
		why: "a review edited after signing",
		change: {
			evidence: good.evidence.map(({ record, attestation }) => ({
				record: { ...record, expiresAt: NOW + 9 * HOUR },
				attestation,
			})),
		},
		evidence: { conformance: { status: "missing" } },
	},
	{
		why: "an expired review",
		change: {
			evidence: [
				await review(lab, {
					kind: "conformance",
					subject: DIGEST,
					expiresAt: NOW,
				}),
			],
		},
		evidence: { conformance: { status: "expired", expiredAt: NOW } },
	},
	{
		why: "a review whose signature expired",
		change: {
			evidence: [
				await review(lab, { kind: "conformance", subject: DIGEST }, NOW - 5),
			],
		},
		evidence: { conformance: { status: "expired", expiredAt: NOW - 5 } },
	},
	{
		why: "a newer failed review",
		change: {
			evidence: [
				...good.evidence,
				await review(lab, {
					kind: "security-review",
					subject: DIGEST,
					outcome: "failed",
					summary: "It can read other tenants.",
					issuedAt: NOW - 1,
				}),
			],
		},
		evidence: {
			securityReview: {
				status: "failed",
				reason: "It can read other tenants.",
			},
		},
	},
])("never calls an entry with $why verified", async ({ change, evidence }) => {
	const { provenance, ...rest } = { ...good, ...change };
	const listing = provenance === undefined ? rest : { ...rest, provenance };
	expect(await open([listing]).get(REF)).toMatchObject({
		state: "preview-only",
		evidence,
	});
});

it.each([
	{ identity: undefined, status: "missing", why: "is missing" },
	{
		identity: { ...LATER, expiresAt: NOW },
		status: "expired",
		why: "has expired",
	},
	{
		identity: { ...LATER, verifiedAt: NOW + 1 },
		status: "missing",
		why: "is missing",
	},
])(
	"shows a publisher identity check as $status",
	async ({ identity, status, why }) => {
		const { identity: _, ...unchecked } = publisher;
		const listed = {
			...unchecked,
			...(identity !== undefined && { identity }),
		};
		expect(await open([good], { publishers: [listed] }).get(REF)).toMatchObject(
			{
				state: "preview-only",
				reasons: [`The publisher identity ${why}.`],
				evidence: { identity: { status } },
			},
		);
	},
);

it("resolves simultaneous reviews independently of listing order", async () => {
	const expired = await review(lab, {
		kind: "conformance",
		subject: DIGEST,
		expiresAt: NOW,
	});
	const failed = await review(lab, {
		kind: "conformance",
		subject: DIGEST,
		outcome: "failed",
		summary: "The contract changed.",
	});
	for (const [extra, status] of [
		[expired, "expired"],
		[failed, "failed"],
	] as const) {
		const evidence = [...good.evidence, extra];
		const first = await open([{ ...good, evidence }]).get(REF);
		const reversed = await open([
			{ ...good, evidence: evidence.toReversed() },
		]).get(REF);
		expect(first).toEqual(reversed);
		expect(first).toMatchObject({
			state: "preview-only",
			evidence: { conformance: { status } },
		});
	}
});

it("counts a configured reviewer only for other publishers", async () => {
	const dualRole = { ...publisher, id: "lab", signing: { ...lab.signing } };
	const own = await listingOf("lab", lab, forge, lab);
	const market = open([own, good], { publishers: [dualRole, publisher] });
	expect(await market.get({ ...REF, publisher: "lab" })).toMatchObject({
		state: "preview-only",
		evidence: {
			conformance: { status: "missing" },
			securityReview: { status: "missing" },
		},
	});
	expect(await market.get(REF)).toMatchObject({
		state: "installable",
		evidence: {
			conformance: { status: "verified", by: reviewer.name },
			securityReview: { status: "verified", by: reviewer.name },
		},
	});
});

it("keeps generated entries as previews", async () => {
	const generated = { ...publisher, tier: "generated-sandbox" };
	expect(
		await open([good], { publishers: [generated] }).get(REF),
	).toMatchObject({ state: "preview-only" });
});

it("shows a withdrawn version with the registry's reason", async () => {
	const lifecycle = { state: "yanked", reason: "It leaks keys." };
	expect(await open([{ ...good, lifecycle }]).get(REF)).toMatchObject({
		state: "yanked",
		reasons: ["It leaks keys."],
	});
});

it("shows a private entry only to its own organization in its own tenant", async () => {
	const listing = await listingOf("globex", globex, forge, lab);
	const ref = { ...REF, publisher: "globex" };
	const seenBy = async (viewer: MarketplaceViewer) => {
		const reports: string[] = [];
		const marketplace = open([listing], { viewer, reports });
		return {
			found: (await marketplace.search({})).length,
			opened: (await marketplace.get(ref))?.publisher.organization,
			reports,
		};
	};
	const hidden = { found: 0, opened: undefined, reports: [] };
	expect(
		await Promise.all([
			seenBy({ tenant: "t1", organizations: ["globex"] }),
			seenBy({ tenant: "t1", organizations: ["acme"] }),
			seenBy({ tenant: "t2", organizations: ["globex"] }),
		]),
	).toEqual([{ found: 1, opened: "globex", reports: [] }, hidden, hidden]);
});

it("hides unreadable listings and unknown publishers and tells the operator", async () => {
	const reports: string[] = [];
	const nested = JSON.parse(`${"[".repeat(100_000)}${"]".repeat(100_000)}`);
	const marketplace = open(
		[
			{ ...good, publisher: "stranger" },
			{},
			{ ...good, manifest: { description: "\ud800" } },
			{ ...good, manifest: { nested } },
			good,
		],
		{ reports },
	);
	expect(await marketplace.search({})).toHaveLength(1);
	expect(reports).toEqual([
		"listing 0 names an unknown publisher",
		"listing 1 is not readable",
		"listing 2 is not readable",
		"listing 3 is not readable",
	]);
});

it("finds entries by name and by capability", async () => {
	const queue = await listingOf(
		"acme",
		acme,
		forge,
		lab,
		manifestOf("work-queue", "hobo:queue"),
	);
	const marketplace = open([queue, good]);
	const names = async (query: { name?: string; capability?: string }) =>
		(await marketplace.search(query)).map(({ name }) => name);
	expect([
		await names({}),
		await names({ name: "queue" }),
		await names({ capability: "hobo:kv" }),
		await names({ name: "queue", capability: "hobo:kv" }),
	]).toEqual([["kv-cache", "work-queue"], ["work-queue"], ["kv-cache"], []]);
});

it.each([
	{
		listings: () => Promise.reject(new Error("offline")),
		problem: "the registry cannot be read: offline",
	},
	{
		listings: () => Promise.resolve({ listings: [] }),
		problem: "the registry answered with a list in another format",
	},
])("tells the operator $problem", async ({ listings, problem }) => {
	const reports: string[] = [];
	const marketplace = openMarketplace({
		listings,
		trust: parseMarketplaceTrust({ publishers: [], reviewers: [] }),
		viewer: { tenant: "t1", organizations: [] },
		now: () => NOW * 1000,
		report: (told) => reports.push(told),
	});
	await expect(marketplace.search({})).rejects.toThrow(
		MarketplaceUnavailableError,
	);
	expect(reports).toEqual([problem]);
});

it("ends a signature with no practical end at the last date there is", async () => {
	const attestation = await acme.sign(DIGEST, Number.MAX_SAFE_INTEGER);
	const provenance = await builtBy(forge, DIGEST, {
		ends: Number.MAX_SAFE_INTEGER,
	});
	expect(
		await open([{ ...good, attestation, provenance }]).get(REF),
	).toMatchObject({
		evidence: {
			provenance: { status: "verified", expiresAt: 8_640_000_000_000 },
		},
	});
});

it("does not open with two publishers under one id", () => {
	expect(() => open([], { publishers: [publisher, publisher] })).toThrow(
		"Two publishers have the id acme",
	);
});
