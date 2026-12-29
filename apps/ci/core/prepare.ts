import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import {
	OwnerSelectionChangedError,
	StoreOperationUncertainError,
} from "./owner-channel.js";

export function scopeRunVault(vault: TrustedVault): TrustedVault {
	let ended = false;
	return {
		put(name, value) {
			if (ended) throw new Error("credential run has ended");
			vault.put(name, value);
		},
		has: (name) => !ended && vault.has(name),
		reveal: (name) => (ended ? undefined : vault.reveal(name)),
		drop: (name) => {
			if (!ended) vault.drop(name);
		},
		names: () => (ended ? [] : vault.names()),
		clear: () => {
			if (!ended) {
				ended = true;
				vault.clear();
			}
		},
	};
}

export interface CiPreparation<T> {
	readonly vault: TrustedVault | undefined;
	readonly ownerVault: TrustedVault | undefined;
	readonly retainedSignIns: readonly string[];
	assertCurrent(): void;
	hydrate(vault: TrustedVault): void;
	persist(vault: TrustedVault): void;
	connect(vault: TrustedVault, handoff: TrustedVault): Promise<T>;
}

export async function prepareCi<T>(bindings: CiPreparation<T>): Promise<T> {
	const vault = scopeRunVault(bindings.vault ?? createTrustedVault());
	const handoff = createTrustedVault();
	try {
		bindings.hydrate(vault);
		if (bindings.ownerVault) bindings.hydrate(bindings.ownerVault);
		try {
			const outcome = await bindings.connect(vault, handoff);
			try {
				bindings.assertCurrent();
			} catch (error) {
				if (error instanceof StoreOperationUncertainError) throw error;
				throw new OwnerSelectionChangedError();
			}
			return outcome;
		} finally {
			retainCurrentSignIns(bindings, vault);
		}
	} catch (error) {
		handoff.clear();
		throw error;
	} finally {
		vault.clear();
	}
}

function retainCurrentSignIns<T>(
	bindings: CiPreparation<T>,
	vault: TrustedVault,
): void {
	try {
		bindings.assertCurrent();
	} catch {
		return;
	}
	for (const name of bindings.retainedSignIns) {
		const value = vault.reveal(name);
		if (value !== undefined) bindings.ownerVault?.put(name, value);
	}
	bindings.persist(vault);
}
