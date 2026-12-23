import { createHash } from "node:crypto";
import { access, constants, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandResult } from "@hobo/commands";
import { HoboHomeUnavailable } from "@hobo/core/hobo-home";
import { quoteShellString } from "@hobo/core/source-literals";
import type { AnonymousSessionResult } from "./broker-remote-client.js";
import { defaultHoboHome } from "./hobo-home.js";

const TOKENS_DIRECTORY = "claims/tokens";
const SAVED_TOKEN = /^saved:([0-9a-f]{64})$/u;

export function savedClaimTokenFile(
	home: string,
	source: string,
): string | undefined {
	const id = SAVED_TOKEN.exec(source)?.[1];
	return id && join(home, TOKENS_DIRECTORY, `${id}.token`);
}

export async function forgetClaimToken(file: string | undefined) {
	if (file) await rm(file, { force: true }).catch(() => undefined);
}

export function sessionHoboHome(env: NodeJS.ProcessEnv): string | undefined {
	try {
		return defaultHoboHome(env);
	} catch (error) {
		if (error instanceof HoboHomeUnavailable) return undefined;
		throw error;
	}
}

export async function refuseUnsavableClaimToken(
	home: string | undefined,
): Promise<CommandResult | undefined> {
	try {
		if (home === undefined) throw new Error("no HoBo home");
		const directory = join(home, TOKENS_DIRECTORY);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await access(directory, constants.W_OK | constants.X_OK);
		return undefined;
	} catch {
		return {
			ok: false,
			status: "refused",
			code: "HOBO_UP_CLAIM_TOKEN_UNSAVABLE",
			message:
				"hobo up: the owner's claim token cannot be saved in this session's HoBo home. Nothing was deployed.",
			remediation: [
				"Set HOBO_HOME for this session to a writable directory that the owner can read.",
			],
			data: { command: "up" },
		};
	}
}

export async function saveOwnerClaimToken(
	home: string,
	brokerUri: string,
	{ claimToken }: Pick<AnonymousSessionResult, "claimToken">,
): Promise<string> {
	const source = `saved:${createHash("sha256").update(claimToken).digest("hex")}`;
	const file = savedClaimTokenFile(home, source);
	if (!file) throw new Error("claim token id is malformed");
	await writeFile(file, `${claimToken}\n`, { mode: 0o600 });
	return `hobo claim <account> --broker ${quoteShellString(brokerUri)} --token-file ${source}`;
}
