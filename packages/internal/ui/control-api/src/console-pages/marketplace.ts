import type { Catalogs, ProviderRuling } from "@hobo/control-plane/catalogs";
import type { Organizations } from "@hobo/control-plane/organizations";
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
		"Every check under Evidence passed. That does not mean that your organization allows it.",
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

type OrganizationRuling = Readonly<{
	name: string;
	ruling: ProviderRuling | Readonly<{ ruling: "unread" }>;
}>;

export type MarketplaceRulings = Readonly<{
	open: (session: ConsoleSession) => Readonly<{
		organizations: Pick<Organizations, "list">;
		catalogs: Pick<Catalogs, "rule">;
	}>;
	report: (error: Error) => void;
}>;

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

async function rulingsOn(
	provider: string,
	session: ConsoleSession,
	{ open, report }: MarketplaceRulings,
): Promise<readonly OrganizationRuling[] | undefined> {
	const unread = (cause: unknown) =>
		report(
			new Error(
				"an organization's catalog cannot be read for the marketplace",
				{ cause },
			),
		);
	try {
		const { organizations, catalogs } = open(session);
		const visible = await organizations.list();
		const key = (name: string) => name.normalize("NFKC").toLowerCase();
		const counts = new Map<string, number>();
		for (const { name } of visible) {
			const folded = key(name);
			counts.set(folded, (counts.get(folded) ?? 0) + 1);
		}
		return await Promise.all(
			visible.map(async ({ id, name: label }) => {
				const name = counts.get(key(label)) === 1 ? label : `${label} (${id})`;
				try {
					return { name, ruling: await catalogs.rule(id, provider) };
				} catch (cause) {
					unread(cause);
					return { name, ruling: { ruling: "unread" } } as const;
				}
			}),
		);
	} catch (cause) {
		unread(cause);
		return undefined;
	}
}

function rulingText(
	{ name, ruling }: OrganizationRuling,
	provider: string,
): Markup {
	switch (ruling.ruling) {
		case "refused":
			return markup`<strong>Provider not allowed.</strong> ${ruling.reason}`;
		case "allowed":
			return ruling.decided
				? markup`<strong>Provider allowed.</strong> ${name} allows ${provider}.`
				: markup`<strong>Provider not decided.</strong> ${name} has not decided on ${provider}, and it allows undecided providers.`;
		case "unknown":
			return markup`<strong>No answer.</strong> This console cannot tell whether ${name} allows ${provider}. Do not treat this as allowed.`;
		case "unread":
			return markup`<strong>Could not be read.</strong> Do not treat this as allowed. Try again in a few minutes.`;
	}
}

function decisions(
	provider: string,
	rulings: readonly OrganizationRuling[] | undefined,
): Markup {
	const answers =
		rulings === undefined
			? markup`<p><strong>Your organizations' decisions could not be read.</strong> Do not treat this as allowed. Try again in a few minutes.</p>`
			: rulings.length === 0
				? markup`<p>You belong to no organization, so none has decided for you.</p>`
				: markup`<ul class="list">${rulings.map((held) => markup`<li><h3>${held.name}</h3>${rulingText(held, provider)}</li>`)}</ul>`;
	return markup`<section aria-labelledby="decisions"><h2 id="decisions">Your organizations</h2><p>Your organizations have not decided on this entry itself. They decide on providers, and this entry says that it runs on ${provider}.</p>${answers}</section>`;
}

function entryBody(entry: MarketplaceEntry, decided?: Markup): Markup {
	const { version, state, reasons } = entry;
	const standing = markup`<strong>${STATES[state]}.</strong> ${ADVICE[state]}`;
	const notice =
		state === "installable"
			? markup`<p>${standing}</p>`
			: markup`<div class="alert">${standing}${listed(reasons)}</div>`;
	return markup`<p><a href="${LIST}">All entries</a></p><p>Version ${version}, ${publishedBy(entry)}</p>${notice}${decided}${contents(entry)}`;
}

export function marketplacePages(
	open: (session: ConsoleSession) => Promise<Marketplace>,
	rulings?: MarketplaceRulings,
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
				if (rulings === undefined || entry.state === "refused")
					return { title: entry.name, body: entryBody(entry) };
				const { provider } = entry.manifest;
				return {
					title: entry.name,
					body: entryBody(
						entry,
						decisions(provider, await rulingsOn(provider, session, rulings)),
					),
				};
			},
		},
	];
}
