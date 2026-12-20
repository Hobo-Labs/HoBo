declare const issuedId: unique symbol;
type ProviderIssuedId = string & { readonly [issuedId]: true };
type RevocationOutcome =
	| Readonly<{ kind: "revoked"; id: ProviderIssuedId }>
	| Readonly<{ kind: "unknown"; reason: string }>;
declare function providerIssuedId(value: string): ProviderIssuedId;
declare function revocationUnknown(reason: string): RevocationOutcome;
declare function revocationFromStatus(
	id: ProviderIssuedId,
	status: number,
	success: readonly (200 | 201 | 202 | 204)[],
): RevocationOutcome;

export async function revokeSession(id: string): Promise<RevocationOutcome> {
	const issued = providerIssuedId(id);
	const res = await fetch(`https://pam.example/v1/sessions/${id}:cancel`, {
		method: "POST",
	});
	if (res.status === 404) return revocationUnknown(`no session ${id}`);
	return revocationFromStatus(issued, res.status, [200]);
}

export async function deleteRunnerToken(status: number): Promise<void> {
	if (status === 404) {
		throw new Error("runner not found; the id or installation may be wrong");
	}
}

export async function readArtifact(url: string): Promise<string | undefined> {
	const res = await fetch(url);
	if (res.status === 404) return undefined;
	return res.text();
}

export async function closeArchive(close: () => Promise<void>): Promise<void> {
	await close().catch(() => undefined);
}

export async function readBody(reader: ReadableStreamDefaultReader) {
	await reader.cancel().catch(() => undefined);
}

export function invalidateSession(status: number): void {
	if (!(status !== 410)) throw new Error("session status is unknown");
}
