import {
	GITHUB_APP_CREDENTIAL_KEYS,
	type OpenedSecretStore,
	withStoreWriteLock,
} from "@hobo/ci";

export interface RelaySetupStore {
	read(name: string): Promise<string | undefined>;
	deposit(
		entries: ReadonlyMap<string, string>,
		signal: AbortSignal,
	): Promise<void>;
}

const permitted = new Set<string>([
	...GITHUB_APP_CREDENTIAL_KEYS,
	"HOBO_CI_CONFIG_JSON",
	"HOBO_CI_BOOTSTRAP_TOKEN_SHA256",
	"HOBO_CI_BOOTSTRAP_ACCOUNT_ID",
	"HOBO_CI_CONTROL_TOKENS_JSON",
	"HOBO_CI_PUBLIC_URL",
	"HOBO_CI_ACCOUNT_TOKEN",
]);

function unavailable(): never {
	throw Error("The relay store could not be verified.");
}

export function createRelaySetupStore(
	store: OpenedSecretStore,
	assertCurrent: () => void,
): RelaySetupStore {
	if (store.id !== "bitwarden") unavailable();
	async function read(name: string) {
		if (!permitted.has(name)) unavailable();
		assertCurrent();
		const result = await store.port.access(name);
		assertCurrent();
		if (result.status === "denied" && result.code === "secret-not-found")
			return;
		if (result.status !== "ok" || !result.material) unavailable();
		return result.material;
	}
	return {
		read: (name) => read(name).catch(unavailable),
		async deposit(entries, signal) {
			const proposed = new Map(entries);
			if (!store.withWriteLock || !store.port.createOnly) unavailable();
			const check = () => {
				signal.throwIfAborted();
				assertCurrent();
			};
			try {
				check();
				await withStoreWriteLock(store, async () => {
					const missing = new Map<string, string>();
					for (const [name, value] of proposed) {
						check();
						const existing = await read(name);
						if (!value || (existing !== undefined && existing !== value))
							unavailable();
						if (existing === undefined) missing.set(name, value);
					}
					for (const [name, value] of missing) {
						check();
						await store.port.createOnly?.(name, value);
						if ((await read(name)) !== value) unavailable();
					}
					for (const [name, value] of proposed) {
						check();
						if ((await read(name)) !== value) unavailable();
					}
					check();
				});
				check();
			} catch {
				unavailable();
			}
		},
	};
}
