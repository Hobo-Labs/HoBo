import { setTimeout as delay } from "node:timers/promises";
import type {
	DeploymentCondition,
	TenantDeployment,
	TenantEstate,
	TenantEstateReading,
	TenantState,
	TenantSummary,
} from "@hobo/control-plane/tenant-estate";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
} from "../console.js";
import { type Markup, markup } from "../markup.js";
import { widget } from "./widget.js";

type TenantUsage = Readonly<{
	resources: readonly Readonly<{
		kind: string;
		maxUnits: number;
		usedUnits: number;
	}>[];
}>;

export type AdminPagesOptions = Readonly<{
	operatorTenant: string;
	estate: TenantEstate;
	usage?: (tenant: string) => Promise<TenantUsage | undefined>;
	usageTimeoutMs?: number;
	report: (error: Error) => void;
}>;

type Deployments = TenantSummary["deployments"];
type Reading = Exclude<TenantEstateReading, { state: "unavailable" }>;

const ADMIN = "/console/admin";
const TENANT: ConsolePath = `${ADMIN}/tenant`;
const PAGE_SIZE = 50;
const USAGE_TIMEOUT_MS = 10_000;

const CONDITIONS = {
	"needs-attention": "Needs attention",
	stalled: "No progress for over an hour",
	unknown: "Unknown",
	changing: "Changing",
	"as-planned": "Recorded as planned",
	ended: "Rolled back or removed",
} as const satisfies Record<DeploymentCondition, string>;
const URGENCY = Object.keys(CONDITIONS);
const CONCERNS: ReadonlySet<DeploymentCondition> = new Set([
	"needs-attention",
	"stalled",
]);

const clock = new Intl.DateTimeFormat("en-GB", {
	dateStyle: "medium",
	timeStyle: "short",
	timeZone: "UTC",
});

function time(value: number | string): Markup {
	const at = new Date(value);
	return Number.isNaN(at.getTime())
		? markup`an unknown time`
		: markup`<time datetime="${at.toISOString()}">${clock.format(at)} UTC</time>`;
}

const plural = (count: number, one: string, many = `${one}s`) =>
	`${count} ${count === 1 ? one : many}`;

const link = (path: ConsolePath, query: Readonly<Record<string, string>>) =>
	`${path}?${new URLSearchParams(query)}`;

function countDeployments(
	deployments: readonly TenantDeployment[],
	matches: (condition: DeploymentCondition) => boolean,
): number {
	return new Set(
		deployments
			.filter(({ condition }) => matches(condition))
			.map(({ deploymentId }) => deploymentId),
	).size;
}

const listed = (deployments: Deployments) =>
	deployments === "unreadable" ? [] : deployments;

const running = (deployments: readonly TenantDeployment[]) =>
	countDeployments(deployments, (condition) => condition !== "ended");

const concerns = (deployments: readonly TenantDeployment[]) =>
	countDeployments(deployments, (condition) => CONCERNS.has(condition));

const unknowns = (deployments: readonly TenantDeployment[]) =>
	countDeployments(deployments, (condition) => condition === "unknown");

const hasUnknown = ({ lifecycle, totals, deployments }: TenantSummary) =>
	lifecycle.state === "unknown" ||
	totals === "unreadable" ||
	deployments === "unreadable" ||
	unknowns(deployments) > 0;

const missingLifecycles = ({ tenants }: Reading) =>
	tenants.some(({ lifecycle }) => lifecycle.state === "unknown") &&
	!tenants.some(
		({ lifecycle }) =>
			lifecycle.state === "open" || lifecycle.state === "closed",
	);

const mayOmitTenants = (reading: Reading) =>
	reading.state === "stale" || missingLifecycles(reading);

const rank = (tenant: TenantSummary) =>
	concerns(listed(tenant.deployments)) > 0 ? 0 : hasUnknown(tenant) ? 1 : 2;

function lifecycleText(lifecycle: TenantState): Markup {
	switch (lifecycle.state) {
		case "open":
			return markup`Open`;
		case "unknown":
			return markup`Open or closed: unknown`;
		case "closed":
			return markup`Closed ${time(lifecycle.at)}`;
		case "erased":
			return markup`Erased ${time(lifecycle.at)}`;
	}
}

function freshness({ state, observedAtMs }: Reading): Markup {
	return state === "current"
		? markup`<p class="mute">Records read ${time(observedAtMs)}. Conditions come from recorded events. They are not health checks.</p>`
		: markup`<p class="alert" role="alert">These records could not be refreshed. They were read ${time(observedAtMs)} and may be out of date.</p>`;
}

function figures(
	source: string,
	observedAtMs: number,
	counts: readonly (readonly [string, number | undefined])[],
): Markup {
	return markup`<div class="widgets">${counts.map(([title, value], index) =>
		widget(
			{ id: `${source}-${index}`, title, kind: "count", source },
			{ observedAtMs, ...(value !== undefined && { value }) },
		),
	)}</div>`;
}

function paged<T>(
	items: readonly T[],
	query: URLSearchParams,
	path: ConsolePath,
	show: (item: T) => Markup,
): Markup {
	const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
	const asked = Number(query.get("page") ?? 1);
	const page = Number.isSafeInteger(asked)
		? Math.min(Math.max(asked, 1), pages)
		: 1;
	const start = (page - 1) * PAGE_SIZE;
	const to = (next: number) =>
		link(path, { ...Object.fromEntries(query), page: String(next) });
	const move =
		pages > 1
			? markup`<nav aria-label="Pages"><ul>${[
					...(page > 1
						? [markup`<li><a href="${to(page - 1)}">Previous page</a></li>`]
						: []),
					markup`<li>Page ${page} of ${pages}</li>`,
					...(page < pages
						? [markup`<li><a href="${to(page + 1)}">Next page</a></li>`]
						: []),
				]}</ul></nav>`
			: undefined;
	return markup`<ul class="list">${items.slice(start, start + PAGE_SIZE).map(show)}</ul>${move}`;
}

function tenantRow(summary: TenantSummary): Markup {
	const { tenant, lifecycle, deployments, totals, lastEventAt } = summary;
	const troubled = concerns(listed(deployments));
	const unread = unknowns(listed(deployments));
	const parts = [
		deployments === "unreadable"
			? markup` · <strong>deployments unknown</strong>`
			: markup` · ${plural(running(deployments), "deployment")}`,
		...(troubled > 0
			? [markup` · <strong>${troubled} to look at</strong>`]
			: []),
		...(unread > 0 ? [markup` · <strong>${unread} unknown</strong>`] : []),
		...(totals === "unreadable"
			? [markup` · <strong>organizations unreadable</strong>`]
			: []),
		lastEventAt === undefined
			? markup` · nothing recorded`
			: markup` · last recorded ${time(lastEventAt)}`,
	];
	return markup`<li><h3><a href="${link(TENANT, { id: tenant })}">${tenant}</a></h3><small>${lifecycleText(lifecycle)}${parts}</small></li>`;
}

function overview(reading: Reading, query: URLSearchParams): Markup {
	const { tenants, observedAtMs } = reading;
	const total = (count: (held: readonly TenantDeployment[]) => number) =>
		tenants.some(({ deployments }) => deployments === "unreadable")
			? undefined
			: tenants.reduce(
					(sum, { deployments }) => sum + count(listed(deployments)),
					0,
				);
	const find = query.get("find") ?? "";
	const wanted = find.trim().toLowerCase();
	const found = tenants
		.filter(({ tenant }) => tenant.toLowerCase().includes(wanted))
		.sort((a, b) => rank(a) - rank(b));
	const search = markup`<form method="get" action="${ADMIN}" class="row" role="search"><label>Find a tenant<input name="find" value="${find}" autocomplete="off" spellcheck="false"></label><button>Find</button></form>`;
	const partial = mayOmitTenants(reading);
	const warning = missingLifecycles(reading)
		? markup`<p class="alert">Closed and erased tenants could not be checked, so this list may be incomplete. A tenant with no other records may be missing.</p>`
		: undefined;
	const empty = partial
		? "No matching tenant in the available records."
		: wanted === ""
			? "No tenant has recorded anything yet."
			: "No tenant matches.";
	const list =
		found.length > 0
			? markup`<p class="mute">${plural(found.length, "tenant")}${partial ? " in the available records" : ""}, the ones to look at first.</p>${paged(found, query, ADMIN, tenantRow)}`
			: markup`<p>${empty}</p>`;
	return markup`${freshness(reading)}<section aria-labelledby="overview"><h2 id="overview">Overview</h2>${figures(
		"estate",
		observedAtMs,
		[
			["Tenants", partial ? undefined : tenants.length],
			["Deployments", total(running)],
			["Deployments to look at", total(concerns)],
			["Deployments unknown", total(unknowns)],
		],
	)}</section><section aria-labelledby="tenants"><h2 id="tenants">Tenants</h2>${search}${warning}${list}</section>`;
}

function deploymentRow(deployment: TenantDeployment): Markup {
	const { deploymentId, release, condition, status, resources, lastEventAt } =
		deployment;
	const label = CONCERNS.has(condition)
		? markup`<strong>${CONDITIONS[condition]}</strong>`
		: markup`${CONDITIONS[condition]}`;
	const recorded =
		status === "unreadable"
			? "its records cannot be read"
			: `recorded status: ${status}`;
	const counts = Object.entries(resources).map(
		([state, count]) =>
			markup` · ${plural(count, "resource")} ${state.replaceAll("-", " ")}`,
	);
	return markup`<li><h3>${deploymentId}${release === undefined ? undefined : `, release ${release}`}</h3><p>${label}</p><small>${recorded}${counts} · last recorded ${time(lastEventAt)}</small></li>`;
}

function limits(usage: TenantUsage | undefined | "off" | "failed"): Markup {
	if (usage === "off")
		return markup`<p>This control plane does not report limits here.</p>`;
	if (usage === "failed")
		return markup`<p class="alert">Limits could not be read, so usage is unknown.</p>`;
	if (usage === undefined || usage.resources.length === 0)
		return markup`<p>No limits are recorded for this tenant.</p>`;
	const rows = usage.resources.map(
		({ kind, usedUnits, maxUnits }) =>
			markup`<li>${kind.replaceAll("-", " ")}: ${usedUnits} of ${maxUnits}${usedUnits >= maxUnits ? markup` <strong>Limit reached</strong>` : undefined}</li>`,
	);
	return markup`<ul class="list">${rows}</ul>`;
}

function tenantBody(
	reading: Reading,
	{ lifecycle, lastEventAt, totals, deployments }: TenantSummary,
	usage: Parameters<typeof limits>[0],
	query: URLSearchParams,
): Markup {
	if (lifecycle.state === "erased")
		return markup`<p><a href="${ADMIN}">All tenants</a></p>${freshness(reading)}<p>${lifecycleText(lifecycle)}. The records of this tenant were erased.</p>`;
	const held = totals === "unreadable" ? undefined : totals;
	const ordered = [...listed(deployments)].sort(
		(a, b) => URGENCY.indexOf(a.condition) - URGENCY.indexOf(b.condition),
	);
	const list =
		deployments === "unreadable"
			? markup`<p class="alert">The deployments of this tenant could not be read.</p>`
			: ordered.length > 0
				? paged(ordered, query, TENANT, deploymentRow)
				: markup`<p>No deployments are recorded.</p>`;
	const structure = markup`${held === undefined ? markup`<p class="alert">The organizations of this tenant could not be read.</p>` : undefined}${figures(
		"tenant",
		reading.observedAtMs,
		[
			["Organizations", held?.organizations],
			["Workspaces", held?.workspaces],
			["Projects", held?.projects],
			["Members", held?.members],
		],
	)}`;
	return markup`<p><a href="${ADMIN}">All tenants</a></p>${freshness(reading)}<p>${lifecycleText(lifecycle)}. ${lastEventAt === undefined ? "Nothing is recorded." : markup`Last recorded event ${time(lastEventAt)}.`}</p><section aria-labelledby="deployments"><h2 id="deployments">Deployments</h2>${list}</section><section aria-labelledby="limits"><h2 id="limits">Limits</h2>${limits(usage)}</section><section aria-labelledby="structure"><h2 id="structure">Organizations</h2>${structure}</section>`;
}

export function adminPages(options: AdminPagesOptions): readonly ConsolePage[] {
	const { operatorTenant, estate, report } = options;
	const { usageTimeoutMs = USAGE_TIMEOUT_MS } = options;
	if (!operatorTenant) throw new Error("Name the tenant of the operators");

	async function reading(): Promise<Reading> {
		const read = await estate.read();
		if (read.state === "unavailable")
			throw new ConsoleRefusal(
				503,
				"The control plane's records cannot be read yet, so the state of every tenant is unknown. Try again in a moment.",
				ADMIN,
			);
		return read;
	}

	function tenantOf(read: Reading, id: string | null): TenantSummary {
		const summary = read.tenants.find(({ tenant }) => tenant === id);
		if (summary === undefined)
			throw mayOmitTenants(read)
				? new ConsoleRefusal(
						503,
						read.state === "stale"
							? "These records could not be refreshed. Try again in a moment."
							: "This tenant is not in the records that could be read. Closed and erased tenants could not be checked. Try again in a moment.",
						ADMIN,
					)
				: new ConsoleRefusal(
						404,
						"There is no tenant with that name here.",
						ADMIN,
					);
		return summary;
	}

	async function usageOf(
		usage: NonNullable<AdminPagesOptions["usage"]>,
		tenant: string,
	): Promise<Parameters<typeof limits>[0]> {
		const waiting = new AbortController();
		try {
			return await Promise.race([
				usage(tenant),
				delay(usageTimeoutMs, undefined, { signal: waiting.signal }).then(
					() => {
						throw new Error("The limits of a tenant took too long to read");
					},
				),
			]);
		} catch (error) {
			report(error instanceof Error ? error : new Error(String(error)));
			return "failed";
		} finally {
			waiting.abort();
		}
	}

	return [
		{
			path: ADMIN,
			navigation: "Admin",
			tenant: operatorTenant,
			get: async ({ query }) => ({
				title: "Admin",
				body: overview(await reading(), query),
			}),
		},
		{
			path: TENANT,
			tenant: operatorTenant,
			async get({ query }) {
				const id = query.get("id");
				let read = await reading();
				let summary = tenantOf(read, id);
				let usage: Parameters<typeof limits>[0] = "off";
				if (
					options.usage &&
					summary.lifecycle.state !== "erased" &&
					summary.lifecycle.state !== "unknown"
				) {
					usage = await usageOf(options.usage, summary.tenant);
					read = await reading();
					summary = tenantOf(read, id);
				}
				if (options.usage && summary.lifecycle.state === "unknown")
					usage = "failed";
				return {
					title: summary.tenant,
					body: tenantBody(read, summary, usage, query),
				};
			},
		},
	];
}
