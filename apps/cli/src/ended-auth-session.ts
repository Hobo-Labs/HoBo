import { rmSync } from "node:fs";
import { join } from "node:path";
import { isJsonString } from "./json.js";
import { readSessionDocument, writeSessionDocument } from "./profile-files.js";

export interface EndedAuthSession {
	readonly handleDigest: string;
	readonly issuerSessionId: string;
	readonly authDbPath: string;
	readonly cacheCleared: boolean;
}

function recordPath(hoboHome: string, handleDigest: string): string {
	const name = handleDigest.replace(/[^a-z0-9]/giu, "-");
	return join(hoboHome, "ended-auth-sessions", `${name}.json`);
}

export function recordEndedAuthSession(
	hoboHome: string,
	{ handleDigest, issuerSessionId, authDbPath, cacheCleared }: EndedAuthSession,
): void {
	writeSessionDocument(recordPath(hoboHome, handleDigest), {
		handleDigest,
		issuerSessionId,
		authDbPath,
		cacheCleared,
	});
}

export function findEndedAuthSession(
	hoboHome: string,
	handleDigest: string,
	authDbPath: string,
): EndedAuthSession | undefined {
	const raw = readSessionDocument(recordPath(hoboHome, handleDigest));
	return raw?.handleDigest === handleDigest &&
		raw.authDbPath === authDbPath &&
		isJsonString(raw.issuerSessionId)
		? {
				handleDigest,
				issuerSessionId: raw.issuerSessionId,
				authDbPath,
				cacheCleared: raw.cacheCleared === true,
			}
		: undefined;
}

export function forgetEndedAuthSession(
	hoboHome: string,
	handleDigest: string,
): void {
	rmSync(recordPath(hoboHome, handleDigest), { force: true });
}
