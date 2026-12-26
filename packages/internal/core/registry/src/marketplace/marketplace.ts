import type { JsonValue } from "@hobo/core";
import { isJsonObject, type JsonObject } from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import {
	checkListing,
	checkListingIndex,
	checkShownManifest,
	type ParsedMarketplaceTrust,
} from "../_generated/cue/marketplace/parse.js";
import type {
	Listing,
	Publisher,
} from "../_generated/cue/marketplace/types.js";
import { type BundleManifest, ingestBundleManifest } from "../ingest.js";
import { searchBundles } from "../search.js";
import {
	checkListingSignature,
	type EvidenceStatus,
	type ListingEvidence,
	listingEvidence,
} from "./evidence.js";
import type { ListingSource } from "./source.js";

export type ListingRef = Readonly<{
	publisher: string;
	name: string;
	version: string;
}>;

export type MarketplacePublisher = Readonly<{
	id: string;
	name: string;
	tier: Publisher["tier"];
	organization?: string;
}>;

type Named = Readonly<{
	publisher: MarketplacePublisher;
	name: string;
	version: string;
}>;

export type RefusedEntry = Named &
	Readonly<{ state: "refused"; reasons: readonly string[] }>;

export type VerifiedEntry = Named &
	Readonly<{
		state: "installable" | "preview-only" | "deprecated" | "yanked";
		reasons: readonly string[];
		manifest: BundleManifest;
		digest: string;
		evidence: ListingEvidence;
	}>;

export type MarketplaceEntry = RefusedEntry | VerifiedEntry;

export type MarketplaceViewer = Readonly<{
	tenant: string;
	organizations: readonly string[];
}>;

export type MarketplaceQuery = Readonly<{ name?: string; capability?: string }>;

export type MarketplaceOptions = Readonly<{
	listings: ListingSource;
	trust: ParsedMarketplaceTrust;
	viewer: MarketplaceViewer;
	now: () => number;
	report?: (problem: string) => void;
}>;

export interface Marketplace {
	search(query: MarketplaceQuery): Promise<readonly MarketplaceEntry[]>;
	get(ref: ListingRef): Promise<MarketplaceEntry | undefined>;
}

export class MarketplaceUnavailableError extends Error {
	constructor(options?: ErrorOptions) {
		super("the registry did not return a readable list of entries", options);
		this.name = "MarketplaceUnavailableError";
	}
}

const EVIDENCE_NAMES = {
	identity: "publisher identity",
	provenance: "build provenance",
	conformance: "conformance",
	securityReview: "security review",
} as const satisfies Record<keyof ListingEvidence, string>;

const SHORTFALLS = {
	expired: "has expired",
	failed: "did not pass",
	missing: "is missing",
} as const satisfies Record<
	Exclude<EvidenceStatus["status"], "verified">,
	string
>;

const MAX_DEPTH = 32;

const nestsWithin = (value: JsonValue, depth: number): boolean =>
	!(Array.isArray(value) || isJsonObject(value)) ||
	(depth > 0 &&
		Object.values(value).every((held) => nestsWithin(held, depth - 1)));

function listedIn(raw: JsonValue): readonly JsonValue[] | undefined {
	if (!isJsonObject(raw)) return undefined;
	const index: JsonObject = raw;
	const { listings, ...envelope } = index;
	if (!Array.isArray(listings)) return undefined;
	const empty = listings.map(() => ({}));
	return checkListingIndex({ ...envelope, listings: empty }).ok
		? listings
		: undefined;
}

const coordinate = ({ publisher, name, version }: ListingRef) =>
	`${publisher}/${name}@${version}`;

const visibleTo = (
	publisher: Publisher,
	{ tenant, organizations }: MarketplaceViewer,
) =>
	publisher.tier !== "enterprise-private" ||
	(publisher.tenant === tenant &&
		organizations.includes(publisher.organization));

function standing(
	{ lifecycle }: Listing,
	{ tier }: Publisher,
	evidence: ListingEvidence,
): Pick<VerifiedEntry, "state" | "reasons"> {
	const { state, reason } = lifecycle;
	if (state !== "available")
		return { state, reasons: reason === undefined ? [] : [reason] };
	const reasons = (
		["identity", "provenance", "conformance", "securityReview"] as const
	).flatMap((kind) => {
		const { status } = evidence[kind];
		return status === "verified"
			? []
			: [`The ${EVIDENCE_NAMES[kind]} ${SHORTFALLS[status]}.`];
	});
	if (tier === "generated-sandbox")
		reasons.unshift("Generated entries are for trying out only.");
	return reasons.length > 0
		? { state: "preview-only", reasons }
		: { state: "installable", reasons: [] };
}

export function openMarketplace({
	listings,
	trust: { publishers, reviewers },
	viewer,
	now,
	report,
}: MarketplaceOptions): Marketplace {
	const trusted = new Map<string, Publisher>();
	for (const publisher of publishers) {
		if (trusted.has(publisher.id))
			throw new Error(`Two publishers have the id ${publisher.id}`);
		trusted.set(publisher.id, publisher);
	}

	async function read(): Promise<ReadonlyMap<string, readonly Listing[]>> {
		let raw: JsonValue;
		try {
			raw = await listings();
		} catch (cause) {
			report?.(
				`the registry cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
			);
			throw new MarketplaceUnavailableError({ cause });
		}
		const entries = listedIn(raw);
		if (entries === undefined) {
			report?.("the registry answered with a list in another format");
			throw new MarketplaceUnavailableError();
		}
		const held = new Map<string, Listing[]>();
		for (const [position, entry] of entries.entries()) {
			const listing = nestsWithin(entry, MAX_DEPTH)
				? checkListing(entry)
				: undefined;
			if (listing?.ok !== true) {
				report?.(`listing ${position} is not readable`);
				continue;
			}
			const publisher = trusted.get(listing.value.publisher);
			if (publisher === undefined) {
				report?.(`listing ${position} names an unknown publisher`);
				continue;
			}
			if (!visibleTo(publisher, viewer)) continue;
			const key = coordinate(listing.value);
			held.set(key, [...(held.get(key) ?? []), listing.value]);
		}
		return held;
	}

	async function judged(
		offers: readonly Listing[],
	): Promise<MarketplaceEntry | undefined> {
		const [listing] = offers;
		const publisher = trusted.get(listing?.publisher ?? "");
		if (listing === undefined || publisher === undefined) return undefined;
		const { name, version } = listing;
		const named: Named = {
			publisher: {
				id: publisher.id,
				name: publisher.name,
				tier: publisher.tier,
				...(publisher.tier === "enterprise-private" && {
					organization: publisher.organization,
				}),
			},
			name,
			version,
		};
		const refused = (reasons: readonly string[]): RefusedEntry => ({
			...named,
			state: "refused",
			reasons,
		});
		if (offers.length > 1)
			return refused(["the registry lists this version more than once"]);
		const ingested = ingestBundleManifest(listing.manifest as JsonValue);
		if (!ingested.ok)
			return refused(ingested.errors.map(({ message }) => message));
		const { manifest } = ingested;
		if (manifest.name !== name || manifest.version !== version)
			return refused([
				"the signed contents carry another name or version than the listing",
			]);
		if (!checkShownManifest(manifest).ok)
			return refused([
				"the signed contents hold text that cannot be shown safely",
			]);
		const at = Math.floor(now() / 1000);
		const signature = await checkListingSignature(
			listing,
			manifest,
			publisher,
			at,
		);
		if (signature.status === "refused") return refused(signature.reasons);
		const evidence = await listingEvidence(
			listing,
			publisher,
			reviewers,
			signature,
			at,
		);
		return {
			...named,
			...standing(listing, publisher, evidence),
			manifest,
			digest: signature.digest,
			evidence,
		};
	}

	return {
		async search({ name, capability }) {
			const entries = (
				await Promise.all([...(await read()).values()].map(judged))
			).filter((entry) => entry !== undefined);
			const indexed = entries.map((entry) => ({
				name: entry.name,
				version: entry.version,
				provider: entry.publisher.id,
				ports:
					entry.state === "refused"
						? []
						: entry.manifest.capabilities.map(({ port }) => port),
				manifestDigest: entry.state === "refused" ? "" : entry.digest,
				entry,
			}));
			if (name === undefined && capability === undefined)
				return indexed
					.sort(
						(left, right) =>
							compareCodeUnits(left.name, right.name) ||
							compareCodeUnits(left.version, right.version) ||
							compareCodeUnits(left.provider, right.provider),
					)
					.map(({ entry }) => entry);
			return searchBundles(indexed, {
				...(name !== undefined && { name }),
				...(capability !== undefined && { capability }),
			}).map(({ entry: { entry } }) => entry);
		},
		async get(ref) {
			return judged((await read()).get(coordinate(ref)) ?? []);
		},
	};
}
