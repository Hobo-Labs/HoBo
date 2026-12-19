import {
	alreadyGone,
	type EndedRevocation,
	type ProviderIssuedId,
	providerIssuedId,
	type RevocationOutcome,
	requireAccessEnded,
	revocationFromStatus,
	revoked,
} from "../src/revocation.js";

export function invertedIdsAreNotProviderIssued() {
	// @ts-expect-error
	const id: ProviderIssuedId = `bd-${Date.now()}`;
	// @ts-expect-error
	revoked("session-1");
	// @ts-expect-error
	alreadyGone("session-1", "terminated");
	return id;
}

export function notFoundIsNeverADocumentedSuccess() {
	const id = providerIssuedId("s_1");
	// @ts-expect-error
	revocationFromStatus(id, 404, [404]);
	// @ts-expect-error
	revocationFromStatus(id, 410, [204, 410]);
	// @ts-expect-error
	revocationFromStatus(id, 500, [500]);
	return revocationFromStatus(id, 204, [204]);
}

export function unknownIsNotAnEndedRevocation(outcome: RevocationOutcome) {
	// @ts-expect-error
	const ended: EndedRevocation = outcome;
	const confirmed: EndedRevocation = requireAccessEnded(outcome);
	return [ended, confirmed];
}
