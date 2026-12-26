import {
	type DurableEventStore,
	type EventEnvelope,
	parseEventPosition,
	readJournal,
} from "@hobo/core";
import { compareCodeUnits } from "@hobo/core/order";
import { readDeploymentHistory } from "../orchestrator/history-scope.js";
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
import type { TenantKeyStore } from "../tenant-lifecycle/index.js";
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
	readonly deployments: readonly TenantDeployment[];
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

type RecordedDeployment = Pick<
	TenantDeployment,
	"status" | "resources" | "lastEventAt"
> & { readonly condition: Exclude<DeploymentCondition, "stalled"> };

interface HeldTenant {
	lastEventAt: string;
	totals: TenantSummary["totals"];
	totalsPending: boolean;
	readonly pending: Map<string, string>;
	readonly deployments: Map<string, RecordedDeployment>;
}

interface Observation {
	readonly observedAtMs: number;
	readonly tenants: ReadonlyMap<string, HeldTenant>;
	readonly states: ReadonlyMap<string, TenantState> | undefined;
}

const DEPLOYMENTS = "deployment:";
const DEADLINE_MS = 10_000;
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

export function openTenantEstate(options: TenantEstateOptions): TenantEstate {
	const { journal, store, keys, operatorTenant, report } = options;
	const { now = Date.now, deadlineMs = DEADLINE_MS } = options;
	const held = new Map<string, HeldTenant>();
	let last: { position: bigint; id: string } | undefined;
	let latest: Observation | undefined;
	let running: Promise<boolean> | undefined;

	function note(event: EventEnvelope): void {
		const { tenant, streamId, ts } = event;
		if (tenant === operatorTenant) return;
		const entry = held.get(tenant) ?? {
			lastEventAt: ts,
			totals: NO_TOTALS,
			totalsPending: false,
			pending: new Map(),
			deployments: new Map(),
		};
		held.set(tenant, entry);
		entry.lastEventAt = ts;
		if (streamId === organizationStream(tenant)) entry.totalsPending = true;
		else if (streamId.startsWith(DEPLOYMENTS))
			entry.pending.set(streamId.slice(DEPLOYMENTS.length), ts);
	}

	async function follow(): Promise<void> {
		const resumed = last;
		let verified = resumed === undefined;
		for await (const { position, event } of readJournal(
			journal,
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

	async function readTotals(tenant: string): Promise<OrganizationTotals> {
		const organizations = new Map<string, ParsedOrganization>();
		for await (const event of store.read(organizationStream(tenant))) {
			if (event.tenant !== tenant)
				throw new Error("an organization journal names another tenant");
			applyFact(organizations, parseFact(event));
		}
		return totalsOf([...organizations.values()]);
	}

	async function readDeployment(
		tenant: string,
		deploymentId: string,
		lastEventAt: string,
	): Promise<RecordedDeployment> {
		const row = deploymentViewProjection.get(
			deploymentViewProjection.fold(
				await readDeploymentHistory(store, deploymentId, tenant),
			),
			deploymentId,
		);
		if (row === undefined)
			throw new Error("a deployment stream holds no deployment");
		return {
			status: row.status,
			condition: recordedCondition(row),
			resources: counted(row.resources),
			lastEventAt,
		};
	}

	async function open(tenant: string, entry: HeldTenant): Promise<void> {
		if (entry.totalsPending)
			try {
				entry.totals = await readTotals(tenant);
				entry.totalsPending = false;
			} catch (error) {
				entry.totals = "unreadable";
				report?.(error instanceof Error ? error : new Error(String(error)));
			}
		for (const [deploymentId, lastEventAt] of entry.pending)
			try {
				entry.deployments.set(
					deploymentId,
					await readDeployment(tenant, deploymentId, lastEventAt),
				);
				entry.pending.delete(deploymentId);
			} catch (error) {
				entry.deployments.set(deploymentId, {
					status: "unreadable",
					condition: "unknown",
					resources: {},
					lastEventAt,
				});
				report?.(error instanceof Error ? error : new Error(String(error)));
			}
	}

	async function readStates() {
		const states = new Map<string, TenantState>();
		try {
			for await (const { tenant, closedAt } of keys.closures())
				states.set(tenant, { state: "closed", at: closedAt });
			for await (const { tenant, subject, shreddedAt } of keys.tombstones())
				if (subject === undefined)
					states.set(tenant, { state: "erased", at: shreddedAt });
			return states;
		} catch (error) {
			report?.(error instanceof Error ? error : new Error(String(error)));
			return undefined;
		}
	}

	async function refresh(): Promise<boolean> {
		try {
			const observedAtMs = now();
			await follow();
			const states = await readStates();
			for (const [tenant, entry] of held)
				if (states?.get(tenant)?.state === "erased") {
					entry.deployments.clear();
					entry.pending.clear();
					entry.totals = NO_TOTALS;
					entry.totalsPending = false;
				} else await open(tenant, entry);
			latest = {
				observedAtMs,
				states,
				tenants: new Map(
					[...held].map(([tenant, entry]) => [
						tenant,
						{ ...entry, deployments: new Map(entry.deployments) },
					]),
				),
			};
			return true;
		} catch (error) {
			report?.(error instanceof Error ? error : new Error(String(error)));
			return false;
		} finally {
			running = undefined;
		}
	}

	function summarize({ tenants, states }: Observation): TenantSummary[] {
		const nowMs = now();
		return [...new Set([...tenants.keys(), ...(states?.keys() ?? [])])]
			.sort(compareCodeUnits)
			.map((tenant) => {
				const entry = tenants.get(tenant);
				return {
					tenant,
					lifecycle:
						states === undefined
							? { state: "unknown" }
							: (states.get(tenant) ?? { state: "open" }),
					lastEventAt: entry?.lastEventAt,
					totals: entry?.totals ?? NO_TOTALS,
					deployments: [...(entry?.deployments ?? [])]
						.sort(([a], [b]) => compareCodeUnits(a, b))
						.map(([deploymentId, recorded]) => ({
							...recorded,
							deploymentId,
							condition: conditionAt(
								recorded.condition,
								recorded.lastEventAt,
								nowMs,
							),
						})),
				};
			});
	}

	return {
		async read() {
			running ??= refresh();
			let timer: NodeJS.Timeout | undefined;
			const late = new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), deadlineMs);
			});
			const current = await Promise.race([running, late]);
			clearTimeout(timer);
			return latest === undefined
				? { state: "unavailable" }
				: {
						state: current ? "current" : "stale",
						observedAtMs: latest.observedAtMs,
						tenants: summarize(latest),
					};
		},
	};
}
