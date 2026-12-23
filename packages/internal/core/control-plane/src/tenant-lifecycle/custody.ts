import type { DurableEventStore, EventPosition } from "@hobo/core";
import { everyEvent } from "./facts.js";
import type {
	TenantKeyCustody,
	TenantKeyScope,
	TenantKeyStore,
	TenantKeyWrapper,
} from "./keys.js";
import { sealOf } from "./sealing.js";

interface SealedHistory {
	through: EventPosition | undefined;
	readonly people: Set<string>;
	sealed: boolean;
	scan: Promise<void>;
}

export interface JournalKeyCustody extends TenantKeyCustody {
	forgetHistory(): void;
}

export function createKeyCustody(options: {
	readonly journal: DurableEventStore;
	readonly keys: TenantKeyStore;
	readonly wrapper: TenantKeyWrapper;
	readonly operator: { readonly tenant: string };
}): JournalKeyCustody {
	const { journal, keys, wrapper, operator } = options;
	const histories = new Map<string, SealedHistory>();

	async function extend(tenant: string, history: SealedHistory): Promise<void> {
		for await (const { position, event } of everyEvent(journal, {
			tenant,
			after: history.through,
		})) {
			history.through = position;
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
		forgetHistory: () => histories.clear(),
	});
}
