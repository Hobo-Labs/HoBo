declare const providerIssuedIdBrand: unique symbol;

export type ProviderIssuedId = string & {
	readonly [providerIssuedIdBrand]: "ProviderIssuedId";
};

export type DocumentedSuccessStatus = 200 | 201 | 202 | 204;

export type RevocationOutcome =
	| Readonly<{ kind: "revoked"; id: ProviderIssuedId }>
	| Readonly<{ kind: "already-gone"; id: ProviderIssuedId; evidence: string }>
	| Readonly<{ kind: "unknown"; reason: string }>;

export type EndedRevocation = Extract<
	RevocationOutcome,
	{ kind: "revoked" | "already-gone" }
>;

export class RevocationUnconfirmedError extends Error {
	readonly code = "revocation-unconfirmed";

	constructor(readonly reason: string) {
		super(`revocation is not confirmed: ${reason}`);
		this.name = "RevocationUnconfirmedError";
	}
}

export function providerIssuedId(value: string): ProviderIssuedId {
	if (value.trim().length === 0) {
		throw new TypeError("a provider-issued id must not be blank");
	}
	return value as ProviderIssuedId;
}

export function revoked(id: ProviderIssuedId): RevocationOutcome {
	return Object.freeze({ kind: "revoked", id });
}

export function alreadyGone(
	id: ProviderIssuedId,
	evidence: string,
): RevocationOutcome {
	return Object.freeze({ kind: "already-gone", id, evidence });
}

export function revocationUnknown(reason: string): RevocationOutcome {
	return Object.freeze({ kind: "unknown", reason });
}

export function revocationFromStatus(
	id: ProviderIssuedId,
	status: number,
	documentedSuccess: readonly DocumentedSuccessStatus[],
): RevocationOutcome {
	return documentedSuccess.some((success) => success === status)
		? revoked(id)
		: revocationUnknown(
				`provider answered ${status} for ${id}; documented success is ${documentedSuccess.join(" or ")}`,
			);
}

export function accessEnded(
	outcome: RevocationOutcome,
): outcome is EndedRevocation {
	return outcome.kind !== "unknown";
}

export function requireAccessEnded(
	outcome: RevocationOutcome,
): EndedRevocation {
	if (accessEnded(outcome)) return outcome;
	throw new RevocationUnconfirmedError(outcome.reason);
}
