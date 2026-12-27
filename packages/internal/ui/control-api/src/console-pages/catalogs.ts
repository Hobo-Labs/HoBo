import {
	CatalogError,
	type CatalogErrorCode,
	type Catalogs,
	type EntryState,
	type ListedEntry,
	type OrganizationCatalog,
} from "@hobo/control-plane/catalogs";
import {
	OrganizationError,
	type Organizations,
	organizationPermits,
} from "@hobo/control-plane/organizations";
import { CueConstraintError } from "@hobo/core/cue";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
	type ConsoleRequest,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";

const LIST = "/console/catalogs";

const STATES = {
	approved: "Allowed",
	deprecated: "Only where already in use",
	blocked: "Not allowed",
	retired: "Retired",
	proposed: "Awaiting approval",
} as const satisfies Record<EntryState, string>;

const DECISIONS = {
	shared: ["approved", "deprecated", "blocked"],
	private: ["approved", "deprecated", "blocked", "retired"],
} as const satisfies Record<ListedEntry["source"], readonly EntryState[]>;

const REFUSALS = {
	"entry-not-found": [404, "There is no such provider in this catalog."],
	"entry-changed": [
		409,
		"This provider changed after you opened it, so your decision was not saved. Review the new content and decide again.",
	],
	"id-taken": [
		409,
		"A provider with that ID is already installed. Choose another ID in the manifest.",
	],
	"content-invalid": [
		400,
		"That is not a valid provider manifest. Check it against the hobo.provider-manifest/v1 format.",
	],
	busy: [
		503,
		"Too many changes arrived at once and yours was not saved. Try again.",
	],
} as const satisfies Record<
	Exclude<CatalogErrorCode, "journal-invalid">,
	readonly [ConsoleRefusal["status"], string]
>;

async function answered<T>(work: () => Promise<T>, back: ConsolePath) {
	try {
		return await work();
	} catch (error) {
		if (error instanceof CueConstraintError)
			throw new ConsoleRefusal(
				400,
				"That decision is not valid. Choose a listed state and give the reason on one line of at most 240 characters.",
				back,
			);
		if (error instanceof CatalogError && error.code !== "journal-invalid") {
			const [status, message] = REFUSALS[error.code];
			throw new ConsoleRefusal(status, message, back);
		}
		if (error instanceof OrganizationError && error.code === "not-found")
			throw new ConsoleRefusal(
				404,
				"There is no such organization here.",
				LIST,
			);
		if (error instanceof OrganizationError && error.code === "forbidden")
			throw new ConsoleRefusal(
				403,
				"Your role does not allow this change. Ask an owner of the organization.",
				back,
			);
		throw error;
	}
}

const catalogPath = (organization: string): ConsolePath =>
	`${LIST}/${encodeURIComponent(organization)}`;
const entryPath = (
	organization: string,
	{ source, id }: Pick<ListedEntry, "source" | "id">,
): ConsolePath =>
	`${catalogPath(organization)}/entry?${new URLSearchParams({ source, id })}`;

const standing = ({ state, reason, refusedInReview }: ListedEntry) =>
	markup`<strong>${STATES[state]}</strong>${reason === "" ? undefined : markup`: ${reason}`}${refusedInReview ? markup`<br>The capability review does not allow the version that was added to HoBo. Owners and operators find it under Capabilities.` : undefined}`;

function rows(
	organization: string,
	entries: readonly ListedEntry[],
	none: string,
): Markup {
	if (entries.length === 0) return markup`<p>${none}</p>`;
	return markup`<ul class="list">${entries.map(
		(entry) =>
			markup`<li><h3><a href="${entryPath(organization, entry)}">${entry.title}</a></h3><p>${standing(entry)}</p>${entry.summary === "" ? undefined : markup`<p>${entry.summary}</p>`}<small>Provides ${entry.provides.join(", ") || "nothing"}</small></li>`,
	)}</ul>`;
}

const options = (
	states: readonly EntryState[],
	current: EntryState | undefined,
) =>
	states.map((state) =>
		state === current
			? markup`<option value="${state}" selected>${STATES[state]}</option>`
			: markup`<option value="${state}">${STATES[state]}</option>`,
	);

function catalogBody(
	{ organization, unlisted, entries }: OrganizationCatalog,
	{ session, form }: ConsoleRequest,
): Markup {
	const { id } = organization;
	const path = catalogPath(id);
	const may = (permission: "administer" | "configure") =>
		organizationPermits(organization, session.principal, permission);
	const from = (source: ListedEntry["source"]) =>
		entries.filter((entry) => entry.source === source);
	const rule = may("administer")
		? form(
				`${path}/undecided`,
				markup`<label>Providers without a decision<select name="state">${options(["approved", "blocked"], unlisted)}</select></label><button>Save rule</button>`,
				"row",
			)
		: markup`<p>Providers without a decision: <strong>${STATES[unlisted]}</strong></p>`;
	const propose = may("configure")
		? markup`<section aria-labelledby="propose"><h2 id="propose">Propose a private provider</h2><p>An owner must approve it before a project can use it. A manifest with an ID that is already listed replaces that provider's content, and it needs approval again.</p>${form(`${path}/entries`, markup`<label>Provider manifest (YAML)<textarea name="manifest" required maxlength="20000" rows="12" spellcheck="false"></textarea></label><p><button>Propose provider</button></p>`)}</section>`
		: undefined;
	return markup`<p><a href="${LIST}">All catalogs</a></p><p>Deployments of this organization's projects can use only the providers it allows.</p><section aria-labelledby="shared"><h2 id="shared">Shared providers</h2>${rows(id, from("shared"), "No shared providers are installed.")}${rule}</section><section aria-labelledby="private"><h2 id="private">Private providers</h2><p>Only members of ${organization.name} can see these.</p>${rows(id, from("private"), "No private providers yet.")}</section>${propose}`;
}

function entryBody(
	{ organization }: OrganizationCatalog,
	entry: ListedEntry,
	{ session, form }: ConsoleRequest,
): Markup {
	const { source, id, state, reason, digest, content } = entry;
	const decide = organizationPermits(
		organization,
		session.principal,
		"administer",
	)
		? markup`<section aria-labelledby="decide"><h2 id="decide">Decide</h2>${form(
				`${catalogPath(organization.id)}/entry`,
				markup`<input type="hidden" name="source" value="${source}"><input type="hidden" name="id" value="${id}"><input type="hidden" name="digest" value="${digest}"><label>Decision<select name="state" required>${entry.decided ? undefined : markup`<option value="">Choose a decision</option>`}${options(DECISIONS[source], entry.decided ? state : undefined)}</select></label><label>Reason, shown when a deployment is refused<input name="reason" value="${entry.decided ? reason : ""}" maxlength="240" autocomplete="off"></label><button>Save decision</button>`,
				"row",
			)}</section>`
		: undefined;
	const manifest =
		content === undefined
			? undefined
			: markup`<section aria-labelledby="manifest"><h2 id="manifest">Manifest</h2><pre>${content}</pre></section>`;
	return markup`<p><a href="${catalogPath(organization.id)}">Catalog of ${organization.name}</a></p><p>${standing(entry)}</p><p>${source === "private" ? "Private provider" : "Shared provider"} · provides ${entry.provides.join(", ") || "nothing"}</p>${decide}${manifest}`;
}

export function catalogPages(
	open: (session: ConsoleSession) => Readonly<{
		organizations: Pick<Organizations, "list">;
		catalogs: Catalogs;
	}>,
): readonly ConsolePage[] {
	const one: ConsolePath = `${LIST}/:organization`;
	const read = ({ session, param }: ConsoleRequest) =>
		answered(() => open(session).catalogs.get(param("organization")), LIST);
	return [
		{
			path: LIST,
			navigation: "Catalogs",
			async get({ session }) {
				const held = await open(session).organizations.list();
				return {
					title: "Catalogs",
					body:
						held.length === 0
							? markup`<p>You belong to no organization yet. Each organization has its own catalog.</p>`
							: markup`<ul class="list">${held.map(({ id, name }) => markup`<li><h2><a href="${catalogPath(id)}">${name}</a></h2></li>`)}</ul>`,
				};
			},
		},
		{
			path: one,
			async get(request) {
				const catalog = await read(request);
				return {
					title: `Catalog of ${catalog.organization.name}`,
					body: catalogBody(catalog, request),
				};
			},
		},
		{
			path: `${one}/undecided`,
			async post({ session, param }, form) {
				const organization = param("organization");
				const back = catalogPath(organization);
				await answered(
					() =>
						open(session).catalogs.setUnlisted(
							organization,
							form.get("state") ?? "",
						),
					back,
				);
				return { redirect: back };
			},
		},
		{
			path: `${one}/entries`,
			maxFormBytes: 192 * 1024,
			async post({ session, param }, form) {
				const organization = param("organization");
				const id = await answered(
					() =>
						open(session).catalogs.propose(
							organization,
							form.get("manifest") ?? "",
						),
					catalogPath(organization),
				);
				return { redirect: entryPath(organization, { source: "private", id }) };
			},
		},
		{
			path: `${one}/entry`,
			async get(request) {
				const catalog = await read(request);
				const entry = catalog.entries.find(
					({ source, id }) =>
						source === request.query.get("source") &&
						id === request.query.get("id"),
				);
				if (entry === undefined)
					throw new ConsoleRefusal(
						...REFUSALS["entry-not-found"],
						catalogPath(catalog.organization.id),
					);
				return {
					title: entry.title,
					body: entryBody(catalog, entry, request),
				};
			},
			async post({ session, param }, form) {
				const organization = param("organization");
				const field = (name: string) => form.get(name) ?? "";
				const source = field("source") === "private" ? "private" : "shared";
				const id = field("id");
				const back = entryPath(organization, { source, id });
				const { catalogs } = open(session);
				await answered(
					() =>
						source === "private"
							? catalogs.decidePrivate(
									organization,
									id,
									field("digest"),
									field("state"),
									field("reason").trim(),
								)
							: catalogs.decideShared(
									organization,
									id,
									field("state"),
									field("reason").trim(),
								),
					back,
				);
				return { redirect: back };
			},
		},
	];
}
