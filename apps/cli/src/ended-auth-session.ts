import { rmSync } from "node:fs";
import { join } from "node:path";
import { isJsonString } from "./json.js";
import { readSessionDocument, writeSessionDocument } from "./profile-files.js";

export interface EndedAuthSession {
	readonly handleDigest: string;
	readonly issuerSessionId: string;
}

function recordPath(hoboHome: string): string {
	return join(hoboHome, "ended-auth-session.json");
}

export function recordEndedAuthSession(
	hoboHome: string,
	{ handleDigest, issuerSessionId }: EndedAuthSession,
): void {
	writeSessionDocument(recordPath(hoboHome), { handleDigest, issuerSessionId });
}

export function findEndedAuthSession(
	hoboHome: string,
	handleDigest: string,
): EndedAuthSession | undefined {
	const raw = readSessionDocument(recordPath(hoboHome));
	return raw?.handleDigest === handleDigest && isJsonString(raw.issuerSessionId)
		? { handleDigest, issuerSessionId: raw.issuerSessionId }
		: undefined;
}

export function forgetEndedAuthSession(hoboHome: string): void {
	rmSync(recordPath(hoboHome), { force: true });
}
