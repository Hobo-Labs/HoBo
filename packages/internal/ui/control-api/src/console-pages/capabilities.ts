import {
	type CapabilityReview,
	CapabilityReviewError,
	type CapabilityReviewErrorCode,
	type CapabilityReviewState,
	type CapabilityReviews,
	type ReviewedVersion,
} from "@hobo/control-plane/capability-review";
import {
	type Organization,
	OrganizationError,
	type Organizations,
	organizationPermits,
} from "@hobo/control-plane/organizations";
import { CueConstraintError } from "@hobo/core/cue";
import {
	parseProviderManifest,
	providerFromManifest,
} from "@hobo/manifest-provider";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
	type ConsoleRequest,
	MAX_PARAMETER_LENGTH,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";

const LIST = "/console/capabilities";
const SHOWN_ISSUES = 5;
const MAX_MANIFEST_FORM_BYTES = 512 * 1024;

type Refusal = readonly [ConsoleRefusal["status"], string];

const REFUSALS = {
	"not-found": [404, "There is no such capability here."],
	"own-request": [
		403,
		"You requested this version, so another owner must approve it.",
	],
	"version-changed": [
		409,
		"A newer version was requested while you were reading. Review that one.",
	],
	"already-decided": [409, "Somebody already decided on this version."],
	"nothing-to-review": [
		400,
		"This manifest offers no capability, so there is nothing to review.",
	],
	"built-in": [
		409,
		"That provider is built into HoBo, so a manifest cannot replace it.",
	],
	busy: [
		503,
		"Too many changes arrived at once and yours was not saved. Try again.",
	],
} as const satisfies Record<
	Exclude<CapabilityReviewErrorCode, "journal-invalid">,
	Refusal
>;

const FORBIDDEN: Refusal = [
	403,
	"Your role does not allow this. Ask an owner of the organization.",
];
const NO_ORGANIZATION: Refusal = [404, "There is no such organization here."];

const STATES = {
	requested: "Waiting for review",
	approved: "Approved",
	rejected: "Refused",
	replaced: "Replaced by a newer version",
} as const satisfies Record<CapabilityReviewState, string>;

const ACTIONS = {
	requested: "Requested",
	approved: "Approved",
	rejected: "Refused",
} as const;

export type CapabilityDesk = Readonly<{
	organizations: Pick<Organizations, "list" | "get">;
	reviews: CapabilityReviews;
}>;

function refusalOf(error: Error): Refusal | undefined {
	if (error instanceof CueConstraintError)
		return [400, "Give a reason of 1 to 500 characters on one line."];
	if (error instanceof OrganizationError) {
		if (error.code === "forbidden") return FORBIDDEN;
		return error.code === "not-found" ? NO_ORGANIZATION : undefined;
	}
	return error instanceof CapabilityReviewError &&
		error.code !== "journal-invalid"
		? REFUSALS[error.code]
		: undefined;
}

async function answered<T>(work: Promise<T>, back: ConsolePath): Promise<T> {
	try {
		return await work;
	} catch (error) {
		const refusal = error instanceof Error ? refusalOf(error) : undefined;
		throw refusal === undefined ? error : new ConsoleRefusal(...refusal, back);
	}
}

const queuePath = (organization: string): ConsolePath =>
	`${LIST}/${encodeURIComponent(organization)}`;
const capabilityPath = (
	organization: string,
	providerId: string,
): ConsolePath =>
	`${queuePath(organization)}/${encodeURIComponent(providerId)}`;

const listed = (values: readonly string[], none: string) =>
	values.length > 0 ? [...values].sort().join(", ") : none;

type Offer = ReviewedVersion["definitions"][number];

function priceOf({ cost }: Offer, currency: string | undefined): string {
	if (cost.pricingStatus === "unknown")
		return currency === undefined
			? "not stated in the manifest"
			: "no single unit price, so read the charges in the manifest";
	const amount = `${cost.marginalPrice} ${currency ?? "(currency not stated)"} per ${cost.unit}`;
	return cost.pricingStatus === "estimate" ? `${amount} (estimate)` : amount;
}

function changedFrom(value: string, old: string | undefined) {
	return old === undefined || old === value
		? undefined
		: markup` <strong>Changed.</strong> <small>Approved now: ${old}</small>`;
}

const factsOf = (offer: Offer, currency: string | undefined) =>
	[
		["Features", listed(offer.features, "none listed")],
		["Regions", listed(offer.regions, "none listed")],
		["Price", priceOf(offer, currency)],
	] as const;

function offersOf(shown: ReviewedVersion, used?: ReviewedVersion): Markup {
	const offers = shown.definitions.map((offer) => {
		const before = used?.definitions.find(({ port }) => port === offer.port);
		const previous = new Map(before && factsOf(before, used?.currency));
		const facts = factsOf(offer, shown.currency).map(([name, value]) => {
			return markup`<li>${name}: ${value}${changedFrom(value, previous.get(name))}</li>`;
		});
		return markup`<li><h3>${offer.port}</h3>${used !== undefined && before === undefined ? markup`<strong>New in this version.</strong>` : undefined}<ul>${facts}</ul></li>`;
	});
	const removed = (used?.definitions ?? [])
		.filter(({ port }) => shown.definitions.every((kept) => kept.port !== port))
		.map(
			({ port }) =>
				markup`<li><h3>${port}</h3><strong>No longer offered in this version.</strong></li>`,
		);
	return markup`<ul class="list">${offers}${removed}</ul>`;
}

function historyOf({ history }: ReviewedVersion): Markup {
	const steps = [...history]
		.reverse()
		.map(
			({ action, actor, at, reason }) =>
				markup`<li>${ACTIONS[action]} by ${actor.id} <time datetime="${at}">${at.slice(0, 16).replace("T", " ")} UTC</time>${reason === undefined ? undefined : markup`<br>Reason: ${reason}`}</li>`,
		);
	return markup`<ul class="list">${steps}</ul>`;
}

const termsOf = ({ terms }: ReviewedVersion) =>
	terms === undefined
		? "none recorded"
		: `${terms.url}, last reviewed ${terms.reviewedOn}`;

function evidenceOf(shown: ReviewedVersion, used?: ReviewedVersion): Markup {
	const { version, manifestIndexDigest, terms } = shown;
	const agreement =
		terms === undefined
			? termsOf(shown)
			: markup`<a href="${terms.url}" rel="noreferrer">${terms.url}</a>, last reviewed ${terms.reviewedOn}`;
	return markup`<ul><li>Version: ${version}</li><li>Manifest: ${manifestIndexDigest}${changedFrom(manifestIndexDigest, used?.manifestIndexDigest)}</li><li>Vendor terms: ${agreement}${changedFrom(termsOf(shown), used && termsOf(used))}</li></ul><p>The manifest states what the provider offers. HoBo has not tested it, and no signature or security report comes with this request.</p>`;
}

function decisionForm(
	request: ConsoleRequest,
	path: ConsolePath,
	version: string,
	{
		action,
		label,
		button,
		className,
	}: Readonly<{
		action: "approve" | "reject";
		label: string;
		button: string;
		className: "primary" | "danger";
	}>,
): Markup {
	return request.form(
		`${path}/${action}`,
		markup`<input type="hidden" name="version" value="${version}"><label>${label}<input name="reason" required maxlength="500" autocomplete="off"></label><button class="${className}">${button}</button>`,
		"row",
	);
}

function decisions(
	organization: Organization,
	{ latest, earlier, providerId }: CapabilityReview,
	request: ConsoleRequest,
): Markup {
	const { principal } = request.session;
	if (!organizationPermits(organization, principal, "administer"))
		return markup`<p>Only an owner of ${organization.name} can decide.</p>`;
	const path = capabilityPath(organization.id, providerId);
	const used = [latest, ...earlier].find(({ state }) => state === "approved");
	const own = latest.history.some(
		({ action, actor }) => action === "requested" && actor.id === principal,
	);
	const approve = own
		? markup`<p>You requested this version, so another owner must approve it.</p>`
		: decisionForm(request, path, latest.version, {
				action: "approve",
				label: "Reason to approve",
				button: "Approve this version",
				className: "primary",
			});
	const pending =
		latest.state === "requested"
			? markup`<li>${approve}</li><li>${decisionForm(request, path, latest.version, { action: "reject", label: "Reason to refuse", button: "Refuse this version", className: "danger" })}</li>`
			: undefined;
	const withdraw =
		used === undefined
			? undefined
			: markup`<li><p>Withdrawing the approval records that ${organization.name} no longer accepts the approved version. It does not stop plans, deployments or what already runs.</p>${decisionForm(request, path, used.version, { action: "reject", label: "Reason to withdraw", button: "Withdraw the approval", className: "danger" })}</li>`;
	return latest.state === "rejected" && used === undefined
		? markup`<p>This version was refused. Request it again to reopen the review.</p>`
		: markup`<ul class="list">${pending}${withdraw}</ul>`;
}

function capabilityBody(
	organization: Organization,
	review: CapabilityReview,
	request: ConsoleRequest,
): Markup {
	const { latest, earlier } = review;
	const used = earlier.find(({ state }) => state === "approved");
	const older = earlier.map(
		(entry) =>
			markup`<li><details><summary>${STATES[entry.state]}: ${entry.version.slice(0, 19)}</summary>${offersOf(entry)}${historyOf(entry)}</details></li>`,
	);
	const history =
		older.length > 0
			? markup`<section aria-labelledby="earlier"><h2 id="earlier">Earlier versions</h2><ul class="list">${older}</ul></section>`
			: undefined;
	return markup`<p><a href="${queuePath(organization.id)}">Capabilities of ${organization.name}</a></p><p><strong>${STATES[latest.state]}</strong>${used === undefined ? undefined : ". The earlier approved version stays approved until this one is."}</p><section aria-labelledby="allows"><h2 id="allows">What approval allows</h2><p>Approval records that ${organization.name} accepts ${review.providerId} for these.</p><p><strong>A decision here does not change what gets deployed yet.</strong> <code>hobo plan</code> and <code>hobo deploy</code> use the built-in providers and those added with <code>hobo add</code> or <code>hobo registry add</code>, even one refused here.</p>${offersOf(latest, used)}</section><section aria-labelledby="evidence"><h2 id="evidence">Evidence</h2>${evidenceOf(latest, used)}</section><section aria-labelledby="decision"><h2 id="decision">Decision</h2>${decisions(organization, review, request)}</section><section aria-labelledby="history"><h2 id="history">History</h2>${historyOf(latest)}</section>${history}`;
}

function requestedProvider(text: string, back: ConsolePath) {
	const refuse = (message: string) => new ConsoleRefusal(400, message, back);
	const parsed = parseProviderManifest(text);
	if (!parsed.ok) {
		const issues = parsed.issues
			.slice(0, SHOWN_ISSUES)
			.map(({ path, message }) =>
				path === "" ? message : `${path}: ${message}`,
			)
			.join("; ");
		throw refuse(`This is not a valid provider manifest. ${issues}`);
	}
	const provider = providerFromManifest(parsed.manifest);
	if (provider.id.length > MAX_PARAMETER_LENGTH)
		throw refuse(
			`The provider ID is longer than ${MAX_PARAMETER_LENGTH} characters.`,
		);
	if (provider.shadowedMappings.length > 0)
		throw refuse(
			`Another mapping already uses the port of these mappings, so HoBo would ignore them: ${provider.shadowedMappings.join(", ")}. Merge or remove them.`,
		);
	return provider;
}

async function waitingIn(
	reviews: CapabilityReviews,
	organization: string,
): Promise<string | undefined> {
	try {
		const held = await reviews.list(organization);
		const waiting = held.filter(({ latest }) => latest.state === "requested");
		return `${waiting.length} waiting for review`;
	} catch (error) {
		if (error instanceof OrganizationError) return undefined;
		if (error instanceof CapabilityReviewError)
			return "The requests could not be read.";
		throw error;
	}
}

export function capabilityPages(
	open: (session: ConsoleSession) => CapabilityDesk,
): readonly ConsolePage[] {
	const queue: ConsolePath = `${LIST}/:organization`;
	const one: ConsolePath = `${queue}/:capability`;
	const deciding = (action: "approve" | "reject"): ConsolePage => ({
		path: `${one}/${action}`,
		async post({ session, param }, form) {
			const organization = param("organization");
			const providerId = param("capability");
			const path = capabilityPath(organization, providerId);
			await answered(
				open(session).reviews[action](organization, {
					providerId,
					version: form.get("version") ?? "",
					reason: form.get("reason") ?? "",
				}),
				path,
			);
			return { redirect: path };
		},
	});

	return [
		{
			path: LIST,
			navigation: "Capabilities",
			async get({ session }) {
				const { organizations, reviews } = open(session);
				const held = (await organizations.list()).filter((organization) =>
					organizationPermits(organization, session.principal, "configure"),
				);
				const rows = (
					await Promise.all(
						held.map(async ({ id, name }) => {
							const waiting = await waitingIn(reviews, id);
							return waiting === undefined
								? []
								: [
										markup`<li><h2><a href="${queuePath(id)}">${name}</a></h2><small>${waiting}</small></li>`,
									];
						}),
					)
				).flat();
				return {
					title: "Capabilities",
					body:
						rows.length > 0
							? markup`<p>Choose an organization to see the capabilities requested for it.</p><ul class="list">${rows}</ul>`
							: markup`<p>You are not an owner or operator of any organization, so there is nothing for you to review.</p>`,
				};
			},
		},
		{
			path: queue,
			maxFormBytes: MAX_MANIFEST_FORM_BYTES,
			async get({ session, param, form }) {
				const id = param("organization");
				const { organizations, reviews } = open(session);
				const held = await answered(reviews.list(id), LIST);
				const { name } = await answered(organizations.get(id), LIST);
				const rows = held.map(
					({ providerId, latest }) =>
						markup`<li><h3><a href="${capabilityPath(id, providerId)}">${providerId}</a></h3><small>${STATES[latest.state]} · ${listed(
							latest.definitions.map(({ port }) => port),
							"",
						)}</small></li>`,
				);
				const list =
					rows.length > 0
						? markup`<ul class="list">${rows}</ul>`
						: markup`<p>Nobody has requested a capability yet.</p>`;
				return {
					title: `Capabilities of ${name}`,
					body: markup`<p><a href="${LIST}">All organizations</a></p><section aria-labelledby="requests"><h2 id="requests">Requests</h2>${list}</section><section aria-labelledby="request"><h2 id="request">Request a capability</h2><p>Paste the provider manifest. Requesting an existing provider again asks for a review of the new version.</p>${form(queuePath(id), markup`<label>Provider manifest (YAML or JSON)<textarea name="manifest" rows="10" required spellcheck="false"></textarea></label><p><button>Request a review</button></p>`)}</section>`,
				};
			},
			async post({ session, param }, form) {
				const id = param("organization");
				const back = queuePath(id);
				const { reviews } = open(session);
				await answered(reviews.list(id), back);
				const { providerId } = await answered(
					reviews.request(
						id,
						requestedProvider(form.get("manifest") ?? "", back),
					),
					back,
				);
				return { redirect: capabilityPath(id, providerId) };
			},
		},
		{
			path: one,
			async get(request) {
				const { session, param } = request;
				const id = param("organization");
				const { organizations, reviews } = open(session);
				const back = queuePath(id);
				const review = await answered(
					reviews.get(id, param("capability")),
					back,
				);
				return {
					title: review.providerId,
					body: capabilityBody(
						await answered(organizations.get(id), back),
						review,
						request,
					),
				};
			},
		},
		deciding("approve"),
		deciding("reject"),
	];
}
