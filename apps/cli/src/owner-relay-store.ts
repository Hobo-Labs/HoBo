import {
	GITHUB_APP_CREDENTIAL_KEYS,
	type OpenedSecretStore,
	storeOwnershipRefusal,
	VERCEL_DEPLOY_ENTRIES,
	withPreparedStoreWriteLock,
} from "@hobo/ci";
import { isJsonString } from "./json.js";
import {
	OwnerDeviceFailure,
	preserveStoreReceiptFailure,
	readOwnerSession,
} from "./owner-device-failure.js";

export interface RelaySetupStore {
	checkWritable?(name: string, signal: AbortSignal): Promise<void>;
	read(name: string, signal?: AbortSignal): Promise<string | undefined>;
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

function unavailable(error?: Error): never {
	preserveStoreReceiptFailure(error);
	throw Error("The relay store could not be verified.");
}

export async function readBitwardenEntry(
	port: OpenedSecretStore["port"],
	name: string,
	assertCurrent: () => void,
	signal: AbortSignal = new AbortController().signal,
) {
	const result = await readOwnerSession(async () => {
		assertCurrent();
		try {
			return await port.access(name);
		} catch (error) {
			if (
				error instanceof TypeError &&
				!("code" in error) &&
				error.cause instanceof Error &&
				"code" in error.cause &&
				(error.cause.code === "ECONNRESET" || error.cause.code === "ETIMEDOUT")
			)
				throw error.cause;
			throw error;
		}
	}, signal);
	assertCurrent();
	return result;
}

export function createRelaySetupStore(
	store: OpenedSecretStore,
	assertCurrent: () => void,
): RelaySetupStore {
	return createSetupStore(store, assertCurrent, permitted, checkReplacements);
}

export function createVercelSetupStore(
	store: OpenedSecretStore,
	assertCurrent: () => void,
): RelaySetupStore {
	const token = VERCEL_DEPLOY_ENTRIES.token;
	return createSetupStore(
		store,
		assertCurrent,
		new Set([token]),
		async (proposed, replacements) => {
			const value = proposed.get(token);
			if (
				proposed.size !== 1 ||
				!value ||
				!/^[!-~]{8,4096}$/u.test(value) ||
				[...replacements.keys()].some((key) => key !== token)
			)
				unavailable();
		},
	);
}

function createSetupStore(
	store: OpenedSecretStore,
	assertCurrent: () => void,
	allowed: ReadonlySet<string>,
	validate: typeof checkReplacements,
): RelaySetupStore {
	if (store.id !== "bitwarden") unavailable();
	async function read(name: string, signal?: AbortSignal) {
		if (!allowed.has(name)) unavailable();
		const result = await readBitwardenEntry(
			store.port,
			name,
			assertCurrent,
			signal,
		);
		if (result.status === "denied" && result.code === "secret-not-found")
			return;
		if (
			result.status !== "ok" ||
			!isJsonString(result.material) ||
			(!result.material &&
				!rotatable.has(name) &&
				name !== VERCEL_DEPLOY_ENTRIES.token)
		)
			unavailable();
		return { value: result.material, version: result.versionId };
	}
	async function checkWritable(name: string, signal: AbortSignal) {
		if (!allowed.has(name) || !store.withWriteLock || !store.port.createOnly)
			unavailable();
		signal.throwIfAborted();
		assertCurrent();
		await store.port.proveWritable?.([name]);
		signal.throwIfAborted();
		assertCurrent();
	}
	return {
		checkWritable,
		read: async (name, signal) =>
			(await read(name, signal).catch(unavailable))?.value,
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
				await validate(proposed, replacements);
				check();
				const confirmed = await withPreparedStoreWriteLock<
					{ missing: Map<string, string>; rotations: Map<string, string> },
					boolean
				>(
					store,
					async () => {
						const missing = new Map<string, string>();
						const rotations = new Map<string, string>();
						for (const [name, value] of proposed) {
							check();
							const existing = await read(name, signal);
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
						check();
						if (!missing.size && !rotations.size)
							return { kind: "completed", result: true };
						return { kind: "write", value: { missing, rotations } };
					},
					async ({ missing, rotations }) => {
						let dispatched = false;
						try {
							for (const [name, value] of missing) {
								check();
								dispatched = true;
								await store.port.createOnly?.(name, value);
								if ((await read(name, signal))?.value !== value) unavailable();
							}
							for (const [name, version] of rotations) {
								check();
								const current = await read(name, signal);
								const value = proposed.get(name);
								if (
									!value ||
									current?.version !== version ||
									current.value !== replacements.get(name)
								)
									unavailable();
								check();
								dispatched = true;
								const written = await store.port.put(name, value);
								check();
								const after = await read(name, signal);
								if (
									!written.versionId ||
									after?.value !== value ||
									after.version !== written.versionId
								)
									unavailable();
							}
							for (const [name, value] of proposed) {
								check();
								if ((await read(name, signal))?.value !== value) unavailable();
							}
							check();
							return true;
						} catch (error) {
							if (dispatched)
								throw new OwnerDeviceFailure(
									"HOBO_OWNER_STORE_RECEIPT_MISSING",
								);
							preserveStoreReceiptFailure(
								error instanceof Error ? error : undefined,
							);
							return false;
						}
					},
				);
				check();
				if (!confirmed) unavailable();
			} catch (error) {
				if (
					error instanceof Error &&
					storeOwnershipRefusal(error) !== undefined
				)
					throw error;
				unavailable(error instanceof Error ? error : undefined);
			}
		},
	};
}
