import { createHash } from "node:crypto";
import {
	type Clock,
	type DurableEventStore,
	type EventEnvelope,
	type EventInput,
	readJournal,
} from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { CueConstraintError } from "@hobo/core/cue";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import {
	type ParsedTenantErasureStatement,
	parseSubjectErased,
	parseSubjectErasureStatement,
	parseTenantClosed,
	parseTenantErased,
	parseTenantErasureStatement,
	parseTenantExported,
	parseTenantId,
} from "../_generated/cue/lifecycle/parse.js";
import type {
	SubjectErased,
	TenantClosed,
	TenantErased,
	TenantExported,
} from "../_generated/cue/lifecycle/types.js";
import { CLOUD_EVENTS } from "../events.js";
import { createKeyCustody } from "./custody.js";
import { TenantLifecycleError } from "./errors.js";
import {
	recordFact,
	subjectErased,
	TENANT_LIFECYCLE_EVENTS,
	tenantClosed,
	tenantErased,
	tenantExported,
	tenantLifecycleStream,
} from "./facts.js";
import { KeyRing, type TenantKeyTombstone } from "./keys.js";
import {
	createSealedEventStore,
	type SealedEventStoreOptions,
} from "./sealed-store.js";
import { openEvent, sealOf } from "./sealing.js";

export interface TenantLifecycleOptions extends SealedEventStoreOptions {
	readonly clock: Clock;
	readonly closureBlockers?: (tenant: string) => Promise<readonly string[]>;
}

export interface TenantErasureRequest {
	readonly tenant: string;
	readonly confirm: string;
	readonly statement: string;
}

export interface TenantErasureFailure {
	readonly tenant: string;
	readonly source: "request" | "receipt" | "key-store";
	readonly eventId?: string;
	readonly reason: string;
}

export interface SubjectErasureReport {
	readonly subjects: readonly SubjectErased[];
	readonly failures: readonly TenantErasureFailure[];
}

export interface TenantLifecycleReconciliation extends SubjectErasureReport {
	readonly recorded: number;
	readonly shredded: number;
	readonly closed: number;
}

export interface TenantLifecycle {
	readonly store: DurableEventStore;
	close(tenant: string): Promise<TenantClosed>;
	export(
		tenant: string,
		write: (line: string) => Promise<void>,
	): Promise<TenantExported>;
	erase(request: TenantErasureRequest): Promise<TenantErased>;
	processErasures(): Promise<SubjectErasureReport>;
	reconcile(): Promise<TenantLifecycleReconciliation>;
}

export function tenantErasureComplete(receipt: TenantErased): boolean {
	return receipt.unsealedEvents === 0;
}

export function subjectErasureComplete(receipt: SubjectErased): boolean {
	return receipt.residualEvents === 0;
}

function slot(tenant: string, name: string): string {
	return JSON.stringify([tenant, name]);
}

export function createTenantLifecycle(
	options: TenantLifecycleOptions,
): TenantLifecycle {
	const { journal, keys, operator, clock } = options;
	const custody = createKeyCustody(options);
	const store = createSealedEventStore(options, custody);
	const record = (tenant: string, fact: EventInput) =>
		recordFact(journal, store, operator, tenant, fact);

	function hosted(tenant: string): string {
		if (tenant === operator.tenant)
			throw new TenantLifecycleError(
				"operator-tenant",
				"the operator's own tenant holds every lifecycle receipt",
			);
		return parseTenantId(tenant);
	}

	const keyRow = ({ tenant }: { readonly tenant: string }) => ({
		tenant,
		source: "key-store" as const,
	});

	async function guarded(
		origin: Omit<TenantErasureFailure, "reason">,
		failures: TenantErasureFailure[],
		run: () => Promise<void>,
	): Promise<void> {
		try {
			await run();
		} catch (error) {
			if (
				!(error instanceof TenantLifecycleError) &&
				!(error instanceof CueConstraintError)
			)
				throw error;
			failures.push({ ...origin, reason: error.message });
		}
	}

	async function receipts<T extends { readonly tenant: string }>(
		type: string,
		parse: (value: EventEnvelope["data"]) => T,
		failures: TenantErasureFailure[] = [],
	): Promise<T[]> {
		const found: T[] = [];
		const ring = new KeyRing(custody);
		await ring.writing({ tenant: operator.tenant });
		for await (const { event } of readJournal(journal, {
			tenant: operator.tenant,
			filter: { type },
		})) {
			if (sealOf(event) === undefined) continue;
			const { tenant, id: eventId } = event;
			const origin = { tenant, source: "receipt" as const, eventId };
			await guarded(origin, failures, async () => {
				const receipt = parse((await openEvent(ring, event)).data);
				if (event.streamId === tenantLifecycleStream(receipt.tenant))
					found.push(receipt);
			});
		}
		return found;
	}

	const subjectReceipts = (failures?: TenantErasureFailure[]) =>
		receipts(
			TENANT_LIFECYCLE_EVENTS.SubjectErased,
			parseSubjectErased,
			failures,
		);

	const handledRequests = (held: readonly SubjectErased[]) =>
		new Set(held.map(({ tenant, statement }) => slot(tenant, statement)));

	async function unsealedEvents(tenant: string): Promise<number> {
		let count = 0;
		for await (const { event } of readJournal(journal, { tenant }))
			if (sealOf(event) === undefined) count += 1;
		return count;
	}

	async function residualEvents(tenant: string, id: string): Promise<number> {
		const needle = JSON.stringify(id).slice(1, -1);
		let count = 0;
		for await (const { event } of readJournal(store, { tenant })) {
			const { data } = event;
			const visible =
				event.type === CLOUD_EVENTS.SubjectErasureRequested &&
				isJsonObject(data)
					? { ...event, data: { ...data, subject: "" } }
					: event;
			if (JSON.stringify(visible).includes(needle)) count += 1;
		}
		return count;
	}

	async function eraseRequested(
		done: ReadonlySet<string>,
		failures: TenantErasureFailure[],
	): Promise<SubjectErasureReport> {
		const subjects: SubjectErased[] = [];
		for await (const { event } of readJournal(journal, {
			filter: { type: CLOUD_EVENTS.SubjectErasureRequested },
		})) {
			const { tenant } = event;
			if (sealOf(event) === undefined) {
				failures.push({
					tenant,
					source: "request",
					eventId: event.id,
					reason: "the erasure request is not sealed under its tenant's key",
				});
				continue;
			}
			const origin = { tenant, source: "request" as const, eventId: event.id };
			await guarded(origin, failures, async () => {
				const statement = parseSubjectErasureStatement(`request:${event.id}`);
				if (done.has(slot(tenant, statement))) return;
				const ring = new KeyRing(custody);
				const opened = await openEvent(ring, event);
				const named = isJsonObject(opened.data)
					? opened.data.subject
					: undefined;
				if (!isJsonString(named) || named.length === 0) return;
				const key = await ring.writing({ tenant });
				if (key === "shredded") return;
				const subject = key.subject(named);
				const { shreddedAt } = await keys.shred({
					tenant,
					subject,
					statement,
					shreddedAt: clock.now(),
				});
				const receipt = parseSubjectErased({
					tenant,
					subject,
					statement,
					shreddedAt,
					residualEvents: await residualEvents(tenant, named),
				});
				await record(tenant, subjectErased(receipt));
				subjects.push(receipt);
			});
		}
		return { subjects, failures };
	}

	async function recordTombstone(
		tombstone: TenantKeyTombstone,
		known: ReadonlySet<string>,
	): Promise<boolean> {
		const { tenant, subject, statement, shreddedAt } = tombstone;
		if (subject === undefined)
			return record(
				tenant,
				tenantErased(
					parseTenantErased({
						tenant,
						statement,
						shreddedAt,
						unsealedEvents: await unsealedEvents(tenant),
					}),
				),
			);
		if (known.has(slot(tenant, subject))) return false;
		return record(
			tenant,
			subjectErased(
				parseSubjectErased({ tenant, subject, statement, shreddedAt }),
			),
		);
	}

	async function holdsEvents(tenant: string): Promise<boolean> {
		for await (const _ of readJournal(journal, { tenant })) return true;
		return false;
	}

	async function requireHeld(tenant: string) {
		const held = await keys.find({ tenant });
		if (held === undefined && !(await holdsEvents(tenant)))
			throw new TenantLifecycleError(
				"tenant-unknown",
				`${tenant} has no key and no events here`,
			);
		return held;
	}

	async function admitErasure(
		tenant: string,
		statement: ParsedTenantErasureStatement,
	): Promise<void> {
		if (statement.startsWith("waiver:")) return;
		const digest = statement.slice("backup:".length);
		let through: bigint | undefined;
		for (const exported of await receipts(
			TENANT_LIFECYCLE_EVENTS.TenantExported,
			parseTenantExported,
		))
			if (
				exported.tenant === tenant &&
				constantTimeEqual(exported.digest, digest)
			)
				through = BigInt(exported.throughPosition);
		let last = 0n;
		for await (const { position, event } of readJournal(journal, { tenant }))
			if (event.type !== CLOUD_EVENTS.SubjectErasureRequested) last = position;
		if (through === undefined || last > through)
			throw new TenantLifecycleError(
				"erasure-evidence-stale",
				`no recorded export with that digest covers every event of ${tenant}`,
			);
	}

	const lifecycle: TenantLifecycle = {
		store,

		async close(input) {
			const tenant = hosted(input);
			const prior = await keys.closure(tenant);
			if (prior === undefined) {
				const blockers = (await options.closureBlockers?.(tenant)) ?? [];
				if (blockers.length > 0)
					throw new TenantLifecycleError(
						"closure-blocked",
						`tenant ${tenant} still holds ${blockers.join(", ")}`,
					);
				await requireHeld(tenant);
			}
			const closed = parseTenantClosed(
				prior ?? (await keys.close({ tenant, closedAt: clock.now() })),
			);
			await record(tenant, tenantClosed(closed));
			return closed;
		},

		async export(input, write) {
			const tenant = hosted(input);
			if ((await keys.find({ tenant }))?.state === "shredded")
				throw new TenantLifecycleError(
					"tenant-closed",
					`tenant ${tenant} is erased and has nothing left to export`,
				);
			const digest = createHash("sha256");
			let events = 0;
			let through = 0n;
			for await (const { position, event } of readJournal(store, { tenant })) {
				const line = `${JSON.stringify({ position: position.toString(), event })}\n`;
				digest.update(line);
				await write(line);
				events += 1;
				through = position;
			}
			const exported = parseTenantExported({
				tenant,
				events,
				throughPosition: through.toString(),
				digest: `sha256:${digest.digest("hex")}`,
				exportedAt: clock.now(),
			});
			await record(tenant, tenantExported(exported));
			return exported;
		},

		async erase(request) {
			const tenant = hosted(request.tenant);
			if (request.confirm !== tenant)
				throw new TenantLifecycleError(
					"confirmation-mismatch",
					"the confirmation must repeat the tenant being erased",
				);
			const statement = parseTenantErasureStatement(request.statement);
			if ((await keys.closure(tenant)) === undefined)
				throw new TenantLifecycleError(
					"tenant-open",
					`close ${tenant} before erasing it`,
				);
			const held = await requireHeld(tenant);
			if (held?.state !== "shredded") await admitErasure(tenant, statement);
			const tombstone = await keys.shred({
				tenant,
				statement,
				shreddedAt: clock.now(),
			});
			const receipt = parseTenantErased({
				tenant,
				statement: tombstone.statement,
				shreddedAt: tombstone.shreddedAt,
				unsealedEvents: await unsealedEvents(tenant),
			});
			await record(tenant, tenantErased(receipt));
			return receipt;
		},

		async processErasures() {
			const failures: TenantErasureFailure[] = [];
			return eraseRequested(
				handledRequests(await subjectReceipts(failures)),
				failures,
			);
		},

		async reconcile() {
			const failures: TenantErasureFailure[] = [];
			let closed = 0;
			let shredded = 0;
			let recorded = 0;
			for (const { tenant, closedAt } of await receipts(
				TENANT_LIFECYCLE_EVENTS.TenantClosed,
				parseTenantClosed,
				failures,
			)) {
				if ((await keys.closure(tenant)) !== undefined) continue;
				await keys.close({ tenant, closedAt });
				closed += 1;
			}
			const held = await subjectReceipts(failures);
			const erasures: TenantKeyTombstone[] = [
				...(await receipts(
					TENANT_LIFECYCLE_EVENTS.TenantErased,
					parseTenantErased,
					failures,
				)),
				...held,
			];
			for (const erasure of erasures) {
				if ((await keys.find(erasure))?.state === "shredded") continue;
				const { tenant, subject, statement, shreddedAt } = erasure;
				await keys.shred({ tenant, subject, statement, shreddedAt });
				shredded += 1;
			}
			const { subjects } = await eraseRequested(
				handledRequests(held),
				failures,
			);
			for await (const closure of keys.closures())
				await guarded(keyRow(closure), failures, async () => {
					const fact = tenantClosed(parseTenantClosed(closure));
					if (await record(closure.tenant, fact)) recorded += 1;
				});
			const known = new Set(
				[...held, ...subjects].map(({ tenant, subject }) =>
					slot(tenant, subject),
				),
			);
			for await (const tombstone of keys.tombstones())
				await guarded(keyRow(tombstone), failures, async () => {
					if (await recordTombstone(tombstone, known)) recorded += 1;
				});
			return { closed, shredded, recorded, subjects, failures };
		},
	};
	return Object.freeze(lifecycle);
}
