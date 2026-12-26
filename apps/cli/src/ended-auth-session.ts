import { rmSync } from "node:fs";
import { join } from "node:path";
import { isJsonString } from "./json.js";
import { readSessionDocument, writeSessionDocument } from "./profile-files.js";

export interface EndedAuthSession {
	readonly handleDigest: string;
	readonly issuerSessionId: string;
	readonly authDbPath: string;
}

function recordPath(hoboHome: string, handleDigest: string): string {
	const name = handleDigest.replace(/[^a-z0-9]/giu, "-");
	return join(hoboHome, "ended-auth-sessions", `${name}.json`);
}

export function recordEndedAuthSession(
	hoboHome: string,
	{ handleDigest, issuerSessionId, authDbPath }: EndedAuthSession,
): void {
	writeSessionDocument(recordPath(hoboHome, handleDigest), {
		handleDigest,
		issuerSessionId,
		authDbPath,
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
			}
		: undefined;
}

export function forgetEndedAuthSession(
	hoboHome: string,
	handleDigest: string,
): void {
	try {
		rmSync(recordPath(hoboHome, handleDigest), { force: true });
	} catch {
		return;
	}
}
