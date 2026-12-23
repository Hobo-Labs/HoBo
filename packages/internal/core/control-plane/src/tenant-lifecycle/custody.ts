import {
	type DurableEventStore,
	type EventPosition,
	parseEventPosition,
} from "@hobo/core";
import { everyEvent } from "./facts.js";
import type {
	TenantKeyCustody,
	TenantKeyScope,
	TenantKeyStore,
	TenantKeyWrapper,
} from "./keys.js";
import { sealOf } from "./sealing.js";

interface SealedHistory {
	through:
		| { readonly position: EventPosition; readonly id: string }
		| undefined;
	readonly people: Set<string>;
	sealed: boolean;
	scan: Promise<void>;
}

export function createKeyCustody(options: {
	readonly journal: DurableEventStore;
	readonly keys: TenantKeyStore;
	readonly wrapper: TenantKeyWrapper;
	readonly operator: { readonly tenant: string };
}): TenantKeyCustody {
	const { journal, keys, wrapper, operator } = options;
	const histories = new Map<string, SealedHistory>();

	async function rewritten(
		tenant: string,
		{ through }: SealedHistory,
	): Promise<boolean> {
		if (through === undefined) return false;
		for await (const { position, event } of journal.readAll({
			tenant,
			after: parseEventPosition(through.position - 1n),
			limit: 1,
		}))
			return position !== through.position || event.id !== through.id;
		return true;
	}

	async function extend(tenant: string, history: SealedHistory): Promise<void> {
		if (await rewritten(tenant, history)) {
			history.through = undefined;
			history.sealed = false;
			history.people.clear();
		}
		for await (const { position, event } of everyEvent(journal, {
			tenant,
			after: history.through?.position,
		})) {
			history.through = { position, id: event.id };
			const sealed = sealOf(event);
			if (sealed === undefined) continue;
			history.sealed = true;
			for (const person of sealed.people ?? []) history.people.add(person);
		}
	}

	return Object.freeze({
		keys,
		wrapper,
		operatorTenant: operator.tenant,
		async sealedBefore({ tenant, subject }: TenantKeyScope) {
			const history = histories.get(tenant) ?? {
				through: undefined,
				people: new Set<string>(),
				sealed: false,
				scan: Promise.resolve(),
			};
			histories.set(tenant, history);
			history.scan = history.scan
				.catch(() => {})
				.then(() => extend(tenant, history));
			await history.scan;
			return subject === undefined
				? history.sealed
				: history.people.has(subject);
		},
	});
}
