import {
	GITHUB_APP_CREDENTIAL_KEYS,
	type OpenedSecretStore,
	storeOwnershipRefusal,
	withStoreWriteLock,
} from "@hobo/ci";
import { isJsonString } from "./json.js";

export interface RelaySetupStore {
	read(name: string): Promise<string | undefined>;
	deposit(
		entries: ReadonlyMap<string, string>,
		signal: AbortSignal,
		expected?: ReadonlyMap<string, string>,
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

const rotatable = new Set([
	"HOBO_CI_GITHUB_APP_PRIVATE_KEY",
	"HOBO_CI_GITHUB_APP_CLIENT_SECRET",
	"HOBO_CI_WEBHOOK_SECRET",
]);

async function checkReplacements(
	proposed: ReadonlyMap<string, string>,
	replacements: ReadonlyMap<string, string>,
) {
	if (replacements.size === 0) return;
	const { acceptRelaySetupValue } = await import("@hobo/relay/preflight");
	for (const name of replacements.keys()) {
		const value = proposed.get(name);
		if (
			!rotatable.has(name) ||
			!value ||
			acceptRelaySetupValue(name, value) !== value
		)
			unavailable();
	}
}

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
		if (
			result.status !== "ok" ||
			!isJsonString(result.material) ||
			(!result.material && !rotatable.has(name))
		)
			unavailable();
		return { value: result.material, version: result.versionId };
	}
	return {
		read: async (name) => (await read(name).catch(unavailable))?.value,
		async deposit(entries, signal, expected) {
			const proposed = new Map(entries);
			const replacements = new Map(expected);
			if (!store.withWriteLock || !store.port.createOnly) unavailable();
			const check = () => {
				signal.throwIfAborted();
				assertCurrent();
			};
			try {
				check();
				await checkReplacements(proposed, replacements);
				check();
				await withStoreWriteLock(store, async () => {
					const missing = new Map<string, string>();
					const rotations = new Map<string, string>();
					for (const [name, value] of proposed) {
						check();
						const existing = await read(name);
						if (!value) unavailable();
						if (existing?.value === value) continue;
						if (replacements.has(name)) {
							if (
								!existing?.version ||
								existing.value !== replacements.get(name)
							)
								unavailable();
							rotations.set(name, existing.version);
						} else if (existing) unavailable();
						else missing.set(name, value);
					}
					if (rotations.size > 0)
						await store.port.proveWritable?.([...rotations.keys()]);
					for (const [name, value] of missing) {
						check();
						await store.port.createOnly?.(name, value);
						if ((await read(name))?.value !== value) unavailable();
					}
					for (const [name, version] of rotations) {
						check();
						const current = await read(name);
						const value = proposed.get(name);
						if (
							!value ||
							current?.version !== version ||
							current.value !== replacements.get(name)
						)
							unavailable();
						check();
						const written = await store.port.put(name, value);
						check();
						const after = await read(name);
						if (
							!written.versionId ||
							after?.value !== value ||
							after.version !== written.versionId
						)
							unavailable();
					}
					for (const [name, value] of proposed) {
						check();
						if ((await read(name))?.value !== value) unavailable();
					}
					check();
				});
				check();
			} catch (error) {
				if (
					error instanceof Error &&
					storeOwnershipRefusal(error) !== undefined
				)
					throw error;
				unavailable();
			}
		},
	};
}
