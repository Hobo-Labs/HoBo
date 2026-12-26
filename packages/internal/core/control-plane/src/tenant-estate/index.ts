import {
	type DurableEventStore,
	type EventEnvelope,
	parseEventPosition,
	readJournal,
} from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import { CLOUD_EVENTS } from "../events.js";
import {
	assertDeploymentHistoryScope,
	DeploymentHistoryScopeError,
} from "../orchestrator/history-scope.js";
import { ERASED_PRINCIPAL_PREFIX } from "../orchestrator/ownership.js";
import {
	applyFact,
	organizationStream,
	parseFact,
} from "../organizations/events.js";
import type { ParsedOrganization } from "../organizations/index.js";
import {
	type DeploymentViewRow,
	deploymentViewProjection,
	type ResourceLifecycle,
} from "../projections/deployment-view.js";
import {
	TENANT_LIFECYCLE_EVENTS,
	type TenantKeyStore,
} from "../tenant-lifecycle/index.js";
import { answering } from "./answering.js";
import {
	conditionAt,
	type DeploymentCondition,
	recordedCondition,
} from "./condition.js";

export type { DeploymentCondition } from "./condition.js";

export type TenantState =
	| { readonly state: "open" | "unknown" }
	| { readonly state: "closed" | "erased"; readonly at: string };

export interface TenantDeployment {
	readonly deploymentId: string;
	readonly release?: string;
	readonly condition: DeploymentCondition;
	readonly status: DeploymentViewRow["status"] | "unreadable";
	readonly resources: Readonly<Partial<Record<ResourceLifecycle, number>>>;
	readonly lastEventAt: string;
}

export interface OrganizationTotals {
	readonly organizations: number;
	readonly workspaces: number;
	readonly projects: number;
	readonly members: number;
}

export interface TenantSummary {
	readonly tenant: string;
	readonly lifecycle: TenantState;
	readonly lastEventAt: string | undefined;
	readonly deployments: readonly TenantDeployment[] | "unreadable";
	readonly totals: OrganizationTotals | "unreadable";
}

export type TenantEstateReading =
	| {
			readonly state: "current" | "stale";
			readonly observedAtMs: number;
			readonly tenants: readonly TenantSummary[];
	  }
	| { readonly state: "unavailable" };

export interface TenantEstateOptions {
	readonly journal: Pick<DurableEventStore, "readAll">;
	readonly store: Pick<DurableEventStore, "read">;
	readonly keys: Pick<TenantKeyStore, "closures" | "tombstones">;
	readonly operatorTenant: string;
	readonly now?: () => number;
	readonly deadlineMs?: number;
	readonly report?: (error: Error) => void;
}

export interface TenantEstate {
	read(): Promise<TenantEstateReading>;
}

type RecordedDeployment = Omit<TenantDeployment, "condition"> & {
	readonly condition: Exclude<DeploymentCondition, "stalled">;
};

interface HeldTenant {
	lastEventAt: string;
	totals: TenantSummary["totals"];
	totalsPending: boolean;
	erasedPeople: number;
	readonly pending: Map<string, string>;
	readonly deployments: Map<string, RecordedDeployment>;
}

interface Lifecycles {
	readonly tenants: Map<string, TenantState>;
	readonly erasedPeople: ReadonlyMap<string, number>;
}

interface Observation {
	readonly observedAtMs: number;
	readonly tenants: ReadonlyMap<string, HeldTenant>;
	readonly states: Lifecycles["tenants"] | undefined;
}

const DEPLOYMENTS = "deployment:";
const RELEASES = "release:";
const OWNERSHIP_ONLY: ReadonlySet<string> = new Set([
	CLOUD_EVENTS.DeploymentHeld,
	CLOUD_EVENTS.DeploymentClaimed,
	CLOUD_EVENTS.SubjectErasureRequested,
]);
const DEADLINE_MS = 10_000;
const SILENT_DEADLINES = 3;
const NO_TOTALS: OrganizationTotals = {
	organizations: 0,
	workspaces: 0,
	projects: 0,
	members: 0,
};

function totalsOf(
	organizations: readonly ParsedOrganization[],
): OrganizationTotals {
	const workspaces = organizations.flatMap((entry) => entry.workspaces);
	const people = organizations
		.flatMap(({ members }) => members)
		.map(({ principal }) => principal)
		.filter((principal) => !principal.startsWith(ERASED_PRINCIPAL_PREFIX));
	return {
		organizations: organizations.length,
		workspaces: workspaces.length,
		projects: workspaces.flatMap(({ projects }) => projects).length,
		members: new Set(people).size,
	};
}

function counted(resources: DeploymentViewRow["resources"]) {
	const counts: Partial<Record<ResourceLifecycle, number>> = {};
	for (const state of Object.values(resources))
		counts[state] = (counts[state] ?? 0) + 1;
	return counts;
}

function identify(
	streamId: string,
): Pick<TenantDeployment, "deploymentId" | "release"> {
	if (streamId.startsWith(DEPLOYMENTS))
		return { deploymentId: streamId.slice(DEPLOYMENTS.length) };
	const split = streamId.lastIndexOf(":");
	return {
		deploymentId: streamId.slice(RELEASES.length, split),
		release: streamId.slice(split + 1),
	};
}

function foldDeployment(
	tenant: string,
	streamId: string,
	events: readonly EventEnvelope[],
): RecordedDeployment | undefined {
	const identity = identify(streamId);
	const { deploymentId } = identity;
	if (identity.release === undefined)
		assertDeploymentHistoryScope(events, deploymentId, tenant);
	else if (
		events.some(
			({ tenant: owner, data }) =>
				owner !== tenant ||
				!isJsonObject(data) ||
				data.deploymentId !== deploymentId,
		)
	)
		throw new DeploymentHistoryScopeError();
	if (events.every(({ type }) => OWNERSHIP_ONLY.has(type))) return undefined;
	const row = deploymentViewProjection.get(
		deploymentViewProjection.fold([...events]),
		deploymentId,
	);
	const last = events.at(-1);
	if (row === undefined || last === undefined)
		throw new Error("a deployment stream describes no deployment");
	return {
		...identity,
		status: row.status,
		condition: recordedCondition(row, events, identity.release !== undefined),
		resources: counted(row.resources),
		lastEventAt: last.ts,
	};
}

function foldTotals(
	tenant: string,
	events: readonly EventEnvelope[],
): OrganizationTotals {
	const organizations = new Map<string, ParsedOrganization>();
	for (const event of events) {
		if (event.tenant !== tenant)
			throw new Error("an organization journal names another tenant");
		applyFact(organizations, parseFact(event));
	}
	return totalsOf([...organizations.values()]);
}

function summarize(
	{ observedAtMs, tenants, states }: Observation,
	lifecycleScanPending: boolean,
): TenantSummary[] {
	return [...new Set([...tenants.keys(), ...(states?.keys() ?? [])])]
		.sort(compareCodeUnits)
		.map((tenant) => {
			const entry = tenants.get(tenant);
			const lifecycle: TenantState =
				states === undefined
					? { state: "unknown" }
					: (states.get(tenant) ?? { state: "open" });
			const known = { tenant, lifecycle, lastEventAt: entry?.lastEventAt };
			if (
				lifecycle.state === "unknown" ||
				(lifecycleScanPending && lifecycle.state !== "erased")
			)
				return {
					...known,
					lifecycle: { state: "unknown" },
					totals: "unreadable",
					deployments: "unreadable",
				};
			return {
				...known,
				totals: entry?.totals ?? NO_TOTALS,
				deployments: [...(entry?.deployments ?? [])]
					.sort(([a], [b]) => compareCodeUnits(a, b))
					.map(([, recorded]) => ({
						...recorded,
						condition: conditionAt(
							recorded.condition,
							recorded.lastEventAt,
							observedAtMs,
						),
					})),
			};
		});
}

export function openTenantEstate(options: TenantEstateOptions): TenantEstate {
	const { journal, store, keys, operatorTenant } = options;
	const { now = Date.now, deadlineMs = DEADLINE_MS } = options;
	const silenceMs = deadlineMs * SILENT_DEADLINES;
	const steady = {
		read: (stream: string, from?: number) =>
			answering(store.read(stream, from), silenceMs),
		readAll: (page: Parameters<DurableEventStore["readAll"]>[0]) =>
			answering(journal.readAll(page), silenceMs),
	} satisfies Pick<DurableEventStore, "read" | "readAll">;
	const held = new Map<string, HeldTenant>();
	const erased = new Set<string>();
	let last: { position: bigint; id: string } | undefined;
	let latest: Observation | undefined;
	let running: Promise<boolean> | undefined;
	let lifecycleScanPending = false;
	let requests = 0;
	let checkedThrough = 0;
	let attemptedThrough = 0;

	function tell(cause: Error): void {
		try {
			options.report?.(cause);
		} catch {
			return;
		}
	}

	async function attempt<T>(
		work: () => T | Promise<T>,
	): Promise<{ readonly value: T } | undefined> {
		try {
			return { value: await work() };
		} catch (error) {
			tell(error instanceof Error ? error : new Error(String(error)));
			return undefined;
		}
	}

	async function requireStores(): Promise<void> {
		const page = steady.readAll({ limit: 1 });
		await page.next();
		await page.return(undefined);
		await readLifecycles();
	}

	function dropErasedRecords(tenant: string, state?: TenantState): void {
		erased.add(tenant);
		latest?.states?.set(tenant, state ?? { state: "unknown" });
		for (const entry of [held.get(tenant), latest?.tenants.get(tenant)]) {
			if (!entry) continue;
			entry.totals = NO_TOTALS;
			entry.totalsPending = false;
			entry.erasedPeople = 0;
			entry.pending.clear();
			entry.deployments.clear();
		}
	}

	function note(event: EventEnvelope): void {
		const { tenant, streamId, ts } = event;
		if (tenant === operatorTenant) return;
		const entry = held.get(tenant) ?? {
			lastEventAt: ts,
			totals: NO_TOTALS,
			totalsPending: false,
			erasedPeople: 0,
			pending: new Map(),
			deployments: new Map(),
		};
		held.set(tenant, entry);
		entry.lastEventAt = ts;
		if (erased.has(tenant)) return;
		if (streamId === organizationStream(tenant)) entry.totalsPending = true;
		else if (streamId.startsWith(DEPLOYMENTS) || streamId.startsWith(RELEASES))
			entry.pending.set(streamId, ts);
	}

	async function follow(): Promise<void> {
		const resumed = last;
		let verified = resumed === undefined;
		for await (const { position, event } of readJournal(
			steady,
			resumed && { after: parseEventPosition(resumed.position - 1n) },
		)) {
			if (!verified) {
				if (position !== resumed?.position || event.id !== resumed.id) break;
				verified = true;
				continue;
			}
			note(event);
			last = { position, id: event.id };
		}
		if (verified) return;
		held.clear();
		last = undefined;
		await follow();
	}

	async function readStream<T>(
		tenant: string,
		streamId: string,
		fold: (events: readonly EventEnvelope[]) => T,
	): Promise<{ readonly value: T } | undefined> {
		const read = await attempt(async () => {
			const events: EventEnvelope[] = [];
			for await (const event of steady.read(streamId)) {
				if (
					event.tenant === tenant &&
					event.type === TENANT_LIFECYCLE_EVENTS.EventErased
				) {
					dropErasedRecords(tenant);
					return undefined;
				}
				events.push(event);
			}
			return { value: fold(events) };
		});
		if (read === undefined) await requireStores();
		return read?.value;
	}

	async function open(tenant: string, entry: HeldTenant): Promise<void> {
		if (entry.totalsPending) {
			const totals = await readStream(
				tenant,
				organizationStream(tenant),
				(events) => foldTotals(tenant, events),
			);
			if (erased.has(tenant)) return;
			entry.totals = totals?.value ?? "unreadable";
			entry.totalsPending = totals === undefined;
		}
		for (const [streamId, lastEventAt] of entry.pending) {
			const read = await readStream(tenant, streamId, (events) =>
				foldDeployment(tenant, streamId, events),
			);
			if (erased.has(tenant)) return;
			if (read === undefined) {
				entry.deployments.set(streamId, {
					...identify(streamId),
					status: "unreadable",
					condition: "unknown",
					resources: {},
					lastEventAt,
				});
				continue;
			}
			entry.pending.delete(streamId);
			if (read.value === undefined) entry.deployments.delete(streamId);
			else entry.deployments.set(streamId, read.value);
		}
	}

	async function readLifecycles(): Promise<Lifecycles> {
		lifecycleScanPending = true;
		try {
			return await scanLifecycles();
		} finally {
			lifecycleScanPending = false;
		}
	}

	async function scanLifecycles(): Promise<Lifecycles> {
		const tenants = new Map<string, TenantState>();
		const erasedPeople = new Map<string, number>();
		for await (const { tenant, closedAt } of answering(
			keys.closures(),
			silenceMs,
		))
			tenants.set(tenant, { state: "closed", at: closedAt });
		for await (const { tenant, subject, shreddedAt } of answering(
			keys.tombstones(),
			silenceMs,
		))
			if (subject === undefined) {
				const state: TenantState = { state: "erased", at: shreddedAt };
				tenants.set(tenant, state);
				dropErasedRecords(tenant, state);
			} else erasedPeople.set(tenant, (erasedPeople.get(tenant) ?? 0) + 1);
		return { tenants, erasedPeople };
	}

	async function refreshLifecycles(): Promise<Lifecycles | undefined> {
		const through = requests;
		attemptedThrough = through;
		const lifecycles = (await attempt(readLifecycles))?.value;
		if (lifecycles) checkedThrough = through;
		if (latest) {
			if (lifecycles) {
				for (const tenant of erased)
					if (lifecycles.tenants.get(tenant)?.state !== "erased")
						lifecycles.tenants.set(tenant, { state: "unknown" });
				for (const [tenant, count] of lifecycles.erasedPeople) {
					const entry = latest.tenants.get(tenant);
					if (entry && !erased.has(tenant) && entry.erasedPeople !== count)
						entry.totals = "unreadable";
				}
			}
			latest = {
				...latest,
				states:
					lifecycles?.tenants ??
					new Map(
						[...(latest.states?.keys() ?? [])].map((tenant) => [
							tenant,
							{ state: "unknown" },
						]),
					),
			};
		}
		return lifecycles;
	}

	async function refresh(): Promise<boolean> {
		const done = await attempt(async () => {
			const observedAtMs = now();
			await Promise.resolve();
			const lifecycles = await refreshLifecycles();
			await follow();
			if (
				!lifecycles &&
				(held.size === 0 ||
					[...(latest?.states?.keys() ?? [])].some(
						(tenant) => !held.has(tenant),
					))
			)
				return false;
			for (const [tenant, entry] of held) {
				if (!lifecycles || erased.has(tenant)) continue;
				const people = lifecycles.erasedPeople.get(tenant) ?? 0;
				if (people !== entry.erasedPeople) {
					entry.erasedPeople = people;
					entry.totalsPending = true;
				}
				await open(tenant, entry);
			}
			for (const tenant of erased)
				if (lifecycles?.tenants.get(tenant)?.state !== "erased")
					lifecycles?.tenants.set(tenant, { state: "unknown" });
			latest = {
				observedAtMs,
				states: lifecycles?.tenants,
				tenants: new Map(
					[...held].map(([tenant, entry]) => [
						tenant,
						{ ...entry, deployments: new Map(entry.deployments) },
					]),
				),
			};
			return true;
		});
		if (latest && requests > attemptedThrough) await refreshLifecycles();
		running = undefined;
		return done?.value === true;
	}

	return {
		async read() {
			const asked = now();
			const request = ++requests;
			running ??= refresh();
			let timer: NodeJS.Timeout | undefined;
			const late = new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), deadlineMs);
			});
			const refreshed = await Promise.race([running, late]);
			clearTimeout(timer);
			if (latest === undefined) return { state: "unavailable" };
			const { observedAtMs } = latest;
			return {
				state:
					refreshed && observedAtMs >= asked - deadlineMs ? "current" : "stale",
				observedAtMs,
				tenants: summarize(
					latest,
					lifecycleScanPending || request > checkedThrough,
				),
			};
		},
	};
}
