import { setImmediate as nextTurn } from "node:timers/promises";
import { UsageError } from "@hobo/commands";
import {
	openTenantEstate,
	type TenantEstate,
	type TenantEstateOptions,
	type TenantSummary,
} from "@hobo/control-plane/tenant-estate";
import type { DurableEventStore, EventStore } from "@hobo/core";
import { compareCodeUnits } from "@hobo/core/order";
import type { ConsolePage } from "@hobo/ui-control-api";
import { adminPages } from "@hobo/ui-control-api/console-pages";

type Journal = Pick<DurableEventStore, "read" | "readAll">;

const readsWholeJournal = (store: Pick<EventStore, "read">): store is Journal =>
	"readAll" in store;

const EVENTS_PER_TURN = 100;

async function* inTurns<T>(events: AsyncIterable<T>) {
	let count = 0;
	for await (const event of events) {
		if (count++ % EVENTS_PER_TURN === 0) await nextTurn();
		yield event;
	}
}

const NOTHING_CLOSES_A_TENANT_HERE = {
	async *closures() {},
	async *tombstones() {},
} satisfies TenantEstateOptions["keys"];

function latest(a: string | undefined, b: string | undefined) {
	if (a === undefined || b === undefined) return a ?? b;
	return Date.parse(a) > Date.parse(b) ? a : b;
}

export function joinEstates(
	deployments: TenantEstate,
	organizations: TenantEstate,
): TenantEstate {
	return {
		async read() {
			const [deployed, organized] = await Promise.all([
				deployments.read(),
				organizations.read(),
			]);
			if (deployed.state === "unavailable" || organized.state === "unavailable")
				return { state: "unavailable" };
			const members = new Set(organized.tenants.map(({ tenant }) => tenant));
			const tenants = new Map<string, TenantSummary>(
				deployed.tenants
					.filter(
						({ tenant, deployments: listed }) =>
							listed === "unreadable" ||
							listed.length > 0 ||
							members.has(tenant),
					)
					.map((summary) => [summary.tenant, summary]),
			);
			for (const summary of organized.tenants) {
				const known = tenants.get(summary.tenant);
				tenants.set(
					summary.tenant,
					known === undefined
						? summary
						: {
								...known,
								totals: summary.totals,
								lastEventAt: latest(known.lastEventAt, summary.lastEventAt),
							},
				);
			}
			return {
				state:
					deployed.state === "current" && organized.state === "current"
						? "current"
						: "stale",
				observedAtMs: Math.min(deployed.observedAtMs, organized.observedAtMs),
				tenants: [...tenants.values()].sort((a, b) =>
					compareCodeUnits(a.tenant, b.tenant),
				),
			};
		},
	};
}

type AdminJournals<Deployments> = Readonly<{
	operatorTenant: string;
	deployments: Deployments;
	organizations: Journal;
	report: (error: Error) => void;
}>;

export function openHostEstate({
	operatorTenant,
	deployments,
	organizations,
	report,
}: AdminJournals<Journal>): TenantEstate {
	const open = (journal: Journal) =>
		openTenantEstate({
			journal: { readAll: (page) => inTurns(journal.readAll(page)) },
			store: { read: (stream, from) => inTurns(journal.read(stream, from)) },
			keys: NOTHING_CLOSES_A_TENANT_HERE,
			operatorTenant,
			report,
		});
	return joinEstates(open(deployments), open(organizations));
}

export function consoleAdminPages({
	deployments,
	...rest
}: AdminJournals<Pick<EventStore, "read">>): readonly ConsolePage[] {
	if (!readsWholeJournal(deployments))
		throw new UsageError(
			"The admin pages cannot list the deployments of this HoBo home",
			["Remove operatorTenant from the console configuration."],
		);
	const { operatorTenant, report } = rest;
	const estate = openHostEstate({ ...rest, deployments });
	return adminPages({ operatorTenant, estate, report });
}
