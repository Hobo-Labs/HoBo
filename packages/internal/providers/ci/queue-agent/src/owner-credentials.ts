import {
	createInfisicalClient,
	githubActionsJwtSource,
	type InfisicalClient,
	type JwtSource,
	oidcAuth,
	type ParsedInfisicalBinding,
} from "@hobo/secrets-infisical";

export const OWNER_CREDENTIAL_SCHEME = "owner://";

export type OwnerCredentials = (
	reference: string,
) => string | undefined | Promise<string | undefined>;

export interface OwnerStoreBinding {
	readonly binding: ParsedInfisicalBinding;
	readonly identityId: string;
	readonly jwt?: JwtSource;
	readonly fetch?: typeof fetch;
}

export interface OwnerStorePorts {
	readonly credentials?: OwnerCredentials;
	readonly ownerStore?: OwnerStoreBinding;
}

export class OwnerStoreRequired extends Error {
	constructor(readonly reference: string) {
		super(
			`The CI agent reads ${reference} only from the owner's secret store; start it from a host that holds the owner store session.`,
		);
		this.name = "OwnerStoreRequired";
	}
}

function signIn(store: OwnerStoreBinding): InfisicalClient {
	return createInfisicalClient({
		binding: store.binding,
		auth: oidcAuth({
			identityId: store.identityId,
			jwt:
				store.jwt ??
				githubActionsJwtSource(
					store.fetch === undefined ? {} : { fetch: store.fetch },
				),
		}),
		...(store.fetch !== undefined && { fetch: store.fetch }),
	});
}

export function ownerStoreCredentials(
	ports: OwnerStorePorts = {},
): OwnerCredentials {
	if (ports.credentials) return ports.credentials;
	const store = ports.ownerStore;
	let client: InfisicalClient | undefined;
	return async (reference) => {
		if (store === undefined) throw new OwnerStoreRequired(reference);
		client ??= signIn(store);
		try {
			return (
				await client.getSecret(reference.slice(OWNER_CREDENTIAL_SCHEME.length))
			).value;
		} catch {
			return undefined;
		}
	};
}
