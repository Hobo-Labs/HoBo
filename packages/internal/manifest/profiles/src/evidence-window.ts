export const PROVIDER_EVIDENCE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export class ProviderEvidenceDateError extends Error {
	readonly code = "INVALID_PROVIDER_EVIDENCE_DATE" as const;

	constructor(checkedAt: string) {
		super(
			`provider evidence must be dated YYYY-MM-DD, the day a person read the source; got ${JSON.stringify(checkedAt)}`,
		);
		this.name = "ProviderEvidenceDateError";
	}
}

export function providerEvidenceExpiresAtMs(checkedAt: string): number {
	const checkedAtMs = Date.parse(`${checkedAt}T00:00:00.000Z`);
	if (
		Number.isNaN(checkedAtMs) ||
		new Date(checkedAtMs).toISOString().slice(0, 10) !== checkedAt
	) {
		throw new ProviderEvidenceDateError(checkedAt);
	}
	return checkedAtMs + PROVIDER_EVIDENCE_WINDOW_MS;
}
