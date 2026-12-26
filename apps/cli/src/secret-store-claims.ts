import type { OpenedSecretStore } from "@hobo/ci";
import {
	ClaimStoreUnavailableError,
	supportsAtomicOwnerClaim,
} from "@hobo/ci/owner-store-errors";
import {
	type ClaimableNeonIntent,
	type ClaimableNeonIntentStore,
	parseClaimableNeonIntent,
} from "@hobo/data-neon";

const MAX_ATTEMPTS = 64;

export { ClaimStoreUnavailableError } from "@hobo/ci/owner-store-errors";

function entryName(prefix: string, key: string, attempt: number): string {
	const safe = key.replace(/[^A-Za-z0-9_]/gu, "_").toUpperCase();
	return `${prefix}${safe}_${attempt}`;
}

export function secretStoreClaims(
	store: OpenedSecretStore,
	options: { readonly prefix: string; readonly allowFixture?: boolean },
): ClaimableNeonIntentStore {
	const createOnly = store.port.createOnly?.bind(store.port);
	if (
		createOnly === undefined ||
		!supportsAtomicOwnerClaim(store, options.allowFixture)
	)
		throw new ClaimStoreUnavailableError();

	const claimedKeys = new Set<string>();
	const held = new Map<string, { attempt: number; source: string }>();

	const readEntry = async (
		key: string,
		name: string,
	): Promise<ClaimableNeonIntent | undefined> => {
		const result = await store.port.access(name);
		if (result.status !== "ok") {
			if (result.code === "secret-not-found") return undefined;
			throw new Error("Cannot read the provisioning claim.");
		}
		const intent = parseClaimableNeonIntent(result.material ?? "");
		if (intent?.key !== key)
			throw new Error("The provisioning claim is not valid.");
		return intent;
	};

	const read = async (key: string, attempt: number) => {
		const name = entryName(options.prefix, key, attempt);
		const claim = await readEntry(key, name);
		if (claim === undefined) return undefined;
		if (claim.state !== "in-flight")
			throw new Error(`The provisioning claim in ${store.id} is not valid.`);
		const terminal = await readEntry(key, `${name}_RESULT`);
		if (terminal === undefined) return claim;
		if (terminal.state === "in-flight" || terminal.source !== claim.source)
			throw new Error("The provisioning claim is not valid.");
		return terminal;
	};

	const latest = async (key: string) => {
		let found: { intent: ClaimableNeonIntent; attempt: number } | undefined;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
			const intent = await read(key, attempt);
			if (intent === undefined) return found;
			found = { intent, attempt };
		}
		throw new Error(
			`The provisioning intent ${key} has failed ${MAX_ATTEMPTS} times; resolve it before trying again.`,
		);
	};

	return {
		visibility: "private-custody",
		async get(key) {
			return (await latest(key))?.intent;
		},
		async claim(intent) {
			if (claimedKeys.has(intent.key))
				throw new Error("A claim store instance cannot reuse an intent.");
			const newest = await latest(intent.key);
			if (claimedKeys.has(intent.key))
				throw new Error("A claim store instance cannot reuse an intent.");
			if (newest !== undefined && newest.intent.state !== "failed")
				return false;
			const attempt = (newest?.attempt ?? 0) + 1;
			const outcome = await createOnly(
				entryName(options.prefix, intent.key, attempt),
				JSON.stringify(intent),
			);
			if (outcome.created) {
				claimedKeys.add(intent.key);
				held.set(intent.key, { attempt, source: intent.source });
			}
			return outcome.created;
		},
		async settle(intent) {
			const claim = held.get(intent.key);
			if (claim === undefined || claim.source !== intent.source)
				throw new Error(`No matching claim is held for ${intent.key}.`);
			held.delete(intent.key);
			const outcome = await createOnly(
				`${entryName(options.prefix, intent.key, claim.attempt)}_RESULT`,
				JSON.stringify(intent),
			);
			if (!outcome.created)
				throw new Error(`The claim outcome for ${intent.key} already exists.`);
		},
	};
}
