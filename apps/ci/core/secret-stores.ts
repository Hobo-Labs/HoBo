import type { SecretsPort } from "@hobo/identity-core";

export type PreparedStoreWrite<P, T> =
	| { readonly kind: "completed"; readonly result: T }
	| { readonly kind: "write"; readonly value: P };

export type StoreSignOut =
	| Readonly<{ signedOut: true }>
	| Readonly<{ signedOut: false; code: string }>;

export interface OpenedSecretStore {
	readonly id: string;
	readonly port: SecretsPort;
	readonly reference: (name: string) => string;
	readonly withWriteLock?: <T>(operation: () => Promise<T>) => Promise<T>;
	readonly withPreparedWriteLock?: <P, T>(
		prepareReadOnly: () => Promise<PreparedStoreWrite<P, T>>,
		write: (prepared: P) => Promise<T>,
	) => Promise<T>;
	readonly signOut?: () => Promise<StoreSignOut>;
}

export function withPreparedStoreWriteLock<P, T>(
	store: OpenedSecretStore,
	prepareReadOnly: () => Promise<PreparedStoreWrite<P, T>>,
	write: (prepared: P) => Promise<T>,
): Promise<T> {
	if (store.withPreparedWriteLock)
		return store.withPreparedWriteLock(prepareReadOnly, write);
	return withStoreWriteLock(store, async () => {
		const prepared = await prepareReadOnly();
		return prepared.kind === "completed"
			? prepared.result
			: write(prepared.value);
	});
}

export function withStoreWriteLock<T>(
	store: OpenedSecretStore,
	operation: () => Promise<T>,
): Promise<T> {
	return store.withWriteLock ? store.withWriteLock(operation) : operation();
}
