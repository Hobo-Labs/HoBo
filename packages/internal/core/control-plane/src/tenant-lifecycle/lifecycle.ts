import { createHash } from "node:crypto";
import type {
	Clock,
	DurableEventStore,
	EventEnvelope,
	EventInput,
} from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	cloneAsJson,
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "@hobo/core/json";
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
import { TenantLifecycleError } from "./errors.js";
import {
	everyEvent,
	recordFact,
	subjectErased,
	TENANT_LIFECYCLE_EVENTS,
	type TenantLifecycleOperator,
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
	readonly operator: TenantLifecycleOperator;
	readonly clock: Clock;
	readonly closureBlockers?: (tenant: string) => Promise<readonly string[]>;
}

export interface TenantErasureRequest {
	readonly tenant: string;
	readonly confirm: string;
	readonly statement: string;
}

export interface TenantLifecycleReconciliation {
	readonly recorded: number;
	readonly shredded: number;
	readonly closed: number;
	readonly subjects: readonly SubjectErased[];
}

export interface TenantLifecycle {
	readonly store: DurableEventStore;
	close(tenant: string): Promise<TenantClosed>;
	export(
		tenant: string,
		write: (line: string) => Promise<void>,
	): Promise<TenantExported>;
	erase(request: TenantErasureRequest): Promise<TenantErased>;
	processErasures(): Promise<readonly SubjectErased[]>;
	reconcile(): Promise<TenantLifecycleReconciliation>;
}

export function tenantErasureComplete(receipt: TenantErased): boolean {
	return receipt.unsealedEvents === 0;
}

export function subjectErasureComplete(receipt: SubjectErased): boolean {
	return receipt.residualEvents === 0;
}

function subjectSlot(tenant: string, subject: string): string {
	return JSON.stringify([tenant, subject]);
}

function texts(value: JsonValue): string[] {
	if (isJsonString(value)) return [value];
	if (isJsonArray(value)) return value.flatMap(texts);
	return isJsonObject(value) ? Object.values(value).flatMap(texts) : [];
}

export function createTenantLifecycle(
	options: TenantLifecycleOptions,
): TenantLifecycle {
	const { journal, keys, wrapper, operator, clock } = options;
	const store = createSealedEventStore(options);
	const record = (tenant: string, fact: EventInput) =>
		recordFact(store, operator, tenant, fact);

	function hosted(tenant: string): string {
		if (tenant === operator.tenant)
			throw new TenantLifecycleError(
				"operator-tenant",
				"the operator's own tenant holds every lifecycle receipt",
			);
		return parseTenantId(tenant);
	}

	async function* receipts<T extends { readonly tenant: string }>(
		type: string,
		parse: (value: EventEnvelope["data"]) => T,
	): AsyncGenerator<T> {
		const ring = new KeyRing(keys, wrapper);
		for await (const { event } of everyEvent(journal, {
			tenant: operator.tenant,
			filter: { type },
		})) {
			if (sealOf(event) === undefined) continue;
			const receipt = parse((await openEvent(ring, event)).data);
			if (event.streamId === tenantLifecycleStream(receipt.tenant))
				yield receipt;
		}
	}

	async function erasedSubjects(): Promise<Set<string>> {
		const erased = new Set<string>();
		for await (const { tenant, subject } of receipts(
			TENANT_LIFECYCLE_EVENTS.SubjectErased,
			parseSubjectErased,
		))
			erased.add(subjectSlot(tenant, subject));
		return erased;
	}

	async function unsealedEvents(tenant: string): Promise<number> {
		let count = 0;
		for await (const { event } of everyEvent(journal, { tenant }))
			if (sealOf(event) === undefined) count += 1;
		return count;
	}

	async function residualEvents(
		tenant: string,
		names: (event: EventEnvelope) => boolean,
	): Promise<number> {
		let count = 0;
		for await (const { event } of everyEvent(store, { tenant }))
			if (event.type !== CLOUD_EVENTS.SubjectErasureRequested && names(event))
				count += 1;
		return count;
	}

	async function recordSubject(
		tombstone: Required<TenantKeyTombstone>,
		names: (event: EventEnvelope) => boolean,
	): Promise<{ receipt: SubjectErased; recorded: boolean }> {
		const { tenant, subject, statement, shreddedAt } = tombstone;
		const receipt = parseSubjectErased({
			tenant,
			subject,
			statement,
			shreddedAt,
			residualEvents: await residualEvents(tenant, names),
		});
		return {
			receipt,
			recorded: await record(tenant, subjectErased(receipt)),
		};
	}

	async function eraseRequested(
		done: ReadonlySet<string>,
	): Promise<SubjectErased[]> {
		const erased: SubjectErased[] = [];
		const seen = new Set(done);
		for await (const { event } of everyEvent(store, {
			filter: { type: CLOUD_EVENTS.SubjectErasureRequested },
		})) {
			const { tenant, data } = event;
			const named = isJsonObject(data) ? data.subject : undefined;
			if (!isJsonString(named) || named.length === 0) continue;
			const key = await new KeyRing(keys, wrapper).writing({ tenant });
			if (key === "shredded") continue;
			const subject = key.subject(named);
			if (seen.has(subjectSlot(tenant, subject))) continue;
			seen.add(subjectSlot(tenant, subject));
			const { statement, shreddedAt } = await keys.shred({
				tenant,
				subject,
				statement: parseSubjectErasureStatement(`request:${event.id}`),
				shreddedAt: clock.now(),
			});
			const needle = JSON.stringify(named).slice(1, -1);
			const { receipt } = await recordSubject(
				{ tenant, subject, statement, shreddedAt },
				(held) => JSON.stringify(held).includes(needle),
			);
			erased.push(receipt);
		}
		return erased;
	}

	async function recordTombstone(
		tombstone: TenantKeyTombstone,
		subjects: ReadonlySet<string>,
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
		if (subjects.has(subjectSlot(tenant, subject))) return false;
		const key = await new KeyRing(keys, wrapper).writing({ tenant });
		if (key === "shredded") return false;
		const { recorded } = await recordSubject(
			{ tenant, subject, statement, shreddedAt },
			(event) =>
				texts(cloneAsJson(event)).some((text) => key.subject(text) === subject),
		);
		return recorded;
	}

	async function admitErasure(
		tenant: string,
		statement: ParsedTenantErasureStatement,
	): Promise<void> {
		if (statement.startsWith("waiver:")) return;
		const digest = statement.slice("backup:".length);
		let through: bigint | undefined;
		for await (const event of store.read(tenantLifecycleStream(tenant))) {
			if (event.type !== TENANT_LIFECYCLE_EVENTS.TenantExported) continue;
			const exported = parseTenantExported(event.data);
			if (constantTimeEqual(exported.digest, digest))
				through = BigInt(exported.throughPosition);
		}
		let last = 0n;
		for await (const { position } of everyEvent(journal, { tenant }))
			last = position;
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
			}
			const closed = parseTenantClosed(
				prior ?? (await keys.close({ tenant, closedAt: clock.now() })),
			);
			await record(tenant, tenantClosed(closed));
			return closed;
		},

		async export(input, write) {
			const tenant = hosted(input);
			const digest = createHash("sha256");
			let events = 0;
			let through = 0n;
			for await (const { position, event } of everyEvent(store, { tenant })) {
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
			const held = await keys.find({ tenant });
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

		processErasures: async () => eraseRequested(await erasedSubjects()),

		async reconcile() {
			let closed = 0;
			let shredded = 0;
			let recorded = 0;
			for await (const fact of receipts(
				TENANT_LIFECYCLE_EVENTS.TenantClosed,
				parseTenantClosed,
			)) {
				if ((await keys.closure(fact.tenant)) !== undefined) continue;
				await keys.close({ tenant: fact.tenant, closedAt: fact.closedAt });
				closed += 1;
			}
			const again = async (tombstone: TenantKeyTombstone) => {
				const held = await keys.find(tombstone);
				if (held?.state === "shredded") return;
				await keys.shred(tombstone);
				shredded += 1;
			};
			for await (const { tenant, statement, shreddedAt } of receipts(
				TENANT_LIFECYCLE_EVENTS.TenantErased,
				parseTenantErased,
			))
				await again({ tenant, statement, shreddedAt });
			for await (const { tenant, subject, statement, shreddedAt } of receipts(
				TENANT_LIFECYCLE_EVENTS.SubjectErased,
				parseSubjectErased,
			))
				await again({ tenant, subject, statement, shreddedAt });
			const subjects = await eraseRequested(new Set());
			for await (const closure of keys.closures())
				if (
					await record(closure.tenant, tenantClosed(parseTenantClosed(closure)))
				)
					recorded += 1;
			const known = await erasedSubjects();
			for await (const tombstone of keys.tombstones())
				if (await recordTombstone(tombstone, known)) recorded += 1;
			return { closed, shredded, recorded, subjects };
		},
	};
	return Object.freeze(lifecycle);
}
