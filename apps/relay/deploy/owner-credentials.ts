import {
	hydrateOwnerSignInCache,
	lazyEgressFetch,
	loadDeployCredentials,
	type OwnerStore,
	ownerStore,
	withoutSecretEnv,
} from "@hobo/ci";
import { createTrustedVault, type TrustedVault } from "@hobo/core";
import {
	readSecretStoreBinding,
	SECRET_STORE_BINDING_ENTRY,
} from "@hobo/identity-secret-store-claim";

export interface RelayOwnerCredentials {
	readonly token: string;
	readonly teamId: string;
	readonly binding: string;
}

export type RelayOwnerStoreOpener = (
	family: "ci" | "cd",
	vault: TrustedVault,
) => Promise<Pick<OwnerStore, "chosen" | "opened">>;

export class RelayOwnerCredentialsUnavailable extends Error {
	constructor(
		readonly code:
			| "HOBO_RELAY_OWNER_STORE_UNOPENED"
			| "HOBO_RELAY_DEPLOY_CREDENTIAL_MISSING"
			| "HOBO_RELAY_BINDING_MISSING",
		message: string,
	) {
		super(message);
		this.name = "RelayOwnerCredentialsUnavailable";
	}
}

export function ownerStoreOpener(input: {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}): RelayOwnerStoreOpener {
	const settings = withoutSecretEnv(input.env);
	if (input.env.HOBO_SECRET_STORE)
		settings.HOBO_SECRET_STORE = input.env.HOBO_SECRET_STORE;
	return async (family, vault) => {
		hydrateOwnerSignInCache(family, input.cwd, vault);
		return ownerStore(family, vault, {
			cwd: input.cwd,
			env: settings,
			workloadOidc: input.env,
			fetch: lazyEgressFetch(input.env),
		});
	};
}

async function opened(
	open: RelayOwnerStoreOpener,
	family: "ci" | "cd",
	vault: TrustedVault,
) {
	const owner = await open(family, vault);
	if (!owner.chosen || owner.opened === undefined)
		throw new RelayOwnerCredentialsUnavailable(
			"HOBO_RELAY_OWNER_STORE_UNOPENED",
			"The owner's secret store is not connected. Connect it through HoBo (choose_secret_store, or hobo ci up) and deploy again.",
		);
	return owner.opened;
}

export async function loadRelayOwnerCredentials(
	open: RelayOwnerStoreOpener,
): Promise<RelayOwnerCredentials> {
	const vault = createTrustedVault();
	try {
		await loadDeployCredentials(await opened(open, "cd", vault), vault);
		const token = vault.reveal("VERCEL_TOKEN");
		if (!token)
			throw new RelayOwnerCredentialsUnavailable(
				"HOBO_RELAY_DEPLOY_CREDENTIAL_MISSING",
				"The owner's store holds no Vercel deploy credential for HoBo CD.",
			);
		const relay = await opened(open, "ci", vault);
		const read = await relay.port
			.access(SECRET_STORE_BINDING_ENTRY)
			.catch(() => undefined);
		const binding =
			read?.status === "ok" && read.material ? read.material : undefined;
		const teamId = (() => {
			try {
				return binding === undefined
					? undefined
					: readSecretStoreBinding(binding).vercelTeamId;
			} catch {
				return undefined;
			}
		})();
		if (binding === undefined || !teamId)
			throw new RelayOwnerCredentialsUnavailable(
				"HOBO_RELAY_BINDING_MISSING",
				"The owner's store holds no valid relay secret-store binding with a Vercel team. Run hobo ci secret-store connect through the owner hand-off first.",
			);
		return { token, teamId, binding };
	} finally {
		vault.clear();
	}
}
