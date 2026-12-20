import {
	providerIssuedId,
	type RevocationOutcome,
	revocationFromStatus,
	revocationUnknown,
} from "@hobo/core/revocation";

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
