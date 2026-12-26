import {
	type EvidenceStatus,
	type ListingEvidence,
	type ListingRef,
	type Marketplace,
	type MarketplaceEntry,
	type MarketplacePublisher,
	MarketplaceUnavailableError,
} from "@hobo/registry/marketplace";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";

const LIST = "/console/marketplace";

const STATES = {
	installable: "Evidence complete",
	"preview-only": "Preview only",
	deprecated: "Deprecated",
	yanked: "Withdrawn",
	refused: "Refused",
} as const satisfies Record<MarketplaceEntry["state"], string>;

const ADVICE = {
	installable:
		"Every check below passed. Your organization still decides whether it may be installed.",
	"preview-only": "Do not install this, for these reasons:",
	deprecated: "Do not choose this for new work. The registry gave this reason:",
	yanked: "Do not install this. The registry withdrew it for this reason:",
	refused:
		"Do not install this. It could not be matched to what its publisher signed, so its contents are not shown.",
} as const satisfies Record<MarketplaceEntry["state"], string>;

const TIERS = {
	"generated-sandbox": "generated, for trying out only",
	verified: "independent publisher",
	"hosted-curated": "curated by HoBo",
	"enterprise-private": "private to one of your organizations",
} as const satisfies Record<MarketplacePublisher["tier"], string>;

const EVIDENCE = [
	["identity", "Publisher identity"],
	["provenance", "Build provenance"],
	["conformance", "Conformance"],
	["securityReview", "Security review"],
] as const satisfies readonly (readonly [keyof ListingEvidence, string])[];

const DAY = new Intl.DateTimeFormat("en", {
	dateStyle: "long",
	timeZone: "UTC",
});

async function answered<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		if (error instanceof MarketplaceUnavailableError)
			throw new ConsoleRefusal(
				503,
				"The marketplace cannot be read right now. Try again in a few minutes.",
				LIST,
			);
		throw error;
	}
}

const entryPath = ({ publisher, name, version }: ListingRef): ConsolePath =>
	`${LIST}/${encodeURIComponent(publisher)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;

function day(seconds: number): Markup {
	const date = new Date(seconds * 1000);
	return markup`<time datetime="${date.toISOString()}">${DAY.format(date)} (UTC)</time>`;
}

function evidenceText(evidence: EvidenceStatus): Markup {
	switch (evidence.status) {
		case "verified":
			return markup`<strong>Verified</strong> by ${evidence.by}, valid until ${day(evidence.expiresAt)}`;
		case "expired":
			return markup`<strong>Expired</strong> on ${day(evidence.expiredAt)}. It came from ${evidence.by}.`;
		case "failed":
			return markup`<strong>Failed</strong>, checked by ${evidence.by}. ${evidence.reason}`;
		case "missing":
			return markup`<strong>Missing</strong>. ${evidence.reason}`;
	}
}

const publishedBy = ({ publisher: { name, tier }, state }: MarketplaceEntry) =>
	state === "refused"
		? `listed under ${name}, not confirmed as theirs`
		: `published by ${name}, ${TIERS[tier]}`;

const listed = (reasons: readonly string[]) =>
	reasons.length === 0
		? undefined
		: markup`<ul>${reasons.map((reason) => markup`<li>${reason}</li>`)}</ul>`;

function entryRow(entry: MarketplaceEntry): Markup {
	const { publisher, name, version, state } = entry;
	const summary =
		entry.state === "refused" || entry.manifest.description === ""
			? undefined
			: markup`<p>${entry.manifest.description}</p>`;
	return markup`<li><h2><a href="${entryPath({ publisher: publisher.id, name, version })}">${name} ${version}</a></h2>${summary}<small>${publishedBy(entry)} · <strong>${STATES[state]}</strong></small></li>`;
}

function contents(entry: MarketplaceEntry): Markup | undefined {
	if (entry.state === "refused") return undefined;
	const { manifest, digest, evidence } = entry;
	const checks = EVIDENCE.map(
		([kind, label]) =>
			markup`<li><h3>${label}</h3>${evidenceText(evidence[kind])}</li>`,
	);
	const capabilities = manifest.capabilities.map(
		({ port, features }) =>
			markup`<li>${port}${features.length > 0 ? markup` <small>${features.join(", ")}</small>` : undefined}</li>`,
	);
	const provides =
		capabilities.length > 0
			? markup`<ul class="list">${capabilities}</ul>`
			: markup`<p>It lists no capabilities.</p>`;
	return markup`<section aria-labelledby="evidence"><h2 id="evidence">Evidence</h2><ul class="list">${checks}</ul></section><section aria-labelledby="contents"><h2 id="contents">What it provides</h2>${manifest.description === "" ? undefined : markup`<p>${manifest.description}</p>`}<p>Runs on ${manifest.provider}</p>${provides}<p><small>Signed digest ${digest}</small></p></section>`;
}

function entryBody(entry: MarketplaceEntry): Markup {
	const { version, state, reasons } = entry;
	const standing = markup`<strong>${STATES[state]}.</strong> ${ADVICE[state]}`;
	const notice =
		state === "installable"
			? markup`<p>${standing}</p>`
			: markup`<div class="alert">${standing}${listed(reasons)}</div>`;
	return markup`<p><a href="${LIST}">All entries</a></p><p>Version ${version}, ${publishedBy(entry)}</p>${notice}${contents(entry)}`;
}

export function marketplacePages(
	open: (session: ConsoleSession) => Promise<Marketplace>,
): readonly ConsolePage[] {
	return [
		{
			path: LIST,
			navigation: "Marketplace",
			async get({ session, query }) {
				const name = query.get("name")?.trim() ?? "";
				const capability = query.get("capability")?.trim() ?? "";
				const entries = await answered(
					open(session).then((marketplace) =>
						marketplace.search({
							...(name !== "" && { name }),
							...(capability !== "" && { capability }),
						}),
					),
				);
				const searched = name !== "" || capability !== "";
				const count = markup`<p role="status">${entries.length} ${entries.length === 1 ? "entry" : "entries"}${searched ? " found" : undefined}</p>`;
				const results =
					entries.length > 0
						? markup`${count}<ul class="list">${entries.map(entryRow)}</ul>`
						: markup`<p role="status">${searched ? "No entry matches. Try a shorter name or clear the search." : "The marketplace has no entries for you yet."}</p>`;
				return {
					title: "Marketplace",
					body: markup`<form method="get" action="${LIST}" class="row" role="search"><label>Name<input name="name" value="${name}" maxlength="100" autocomplete="off" spellcheck="false"></label><label>Capability<input name="capability" value="${capability}" maxlength="100" autocomplete="off" spellcheck="false" placeholder="hobo:kv"></label><button>Search</button>${searched ? markup`<a href="${LIST}">Clear search</a>` : undefined}</form>${results}`,
				};
			},
		},
		{
			path: `${LIST}/:publisher/:name/:version`,
			async get({ session, param }) {
				const entry = await answered(
					open(session).then((marketplace) =>
						marketplace.get({
							publisher: param("publisher"),
							name: param("name"),
							version: param("version"),
						}),
					),
				);
				if (entry === undefined)
					throw new ConsoleRefusal(
						404,
						"There is no such entry in the marketplace.",
						LIST,
					);
				return { title: entry.name, body: entryBody(entry) };
			},
		},
	];
}
