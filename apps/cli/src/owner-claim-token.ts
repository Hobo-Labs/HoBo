import { createHash, randomUUID } from "node:crypto";
import {
	access,
	chmod,
	constants,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { CommandResult } from "@hobo/commands";
import { HoboHomeUnavailable } from "@hobo/core/hobo-home";
import { quoteShellString } from "@hobo/core/source-literals";
import { z } from "zod";
import type { AnonymousSessionResult } from "./broker-remote-client.js";
import { normalizeBrokerUri } from "./broker-target.js";
import { defaultHoboHome } from "./hobo-home.js";
import { isJsonObject, isJsonString } from "./json.js";

const TOKENS_DIRECTORY = "claims/tokens";
const SAVED_TOKEN = /^saved:([0-9a-f]{64})$/u;
const TOKEN_FILE = /^[0-9a-f]{64}\.token(?:\.[0-9a-f-]{36})?$/u;
const DAY_MS = 86_400_000;
const EXPIRED_TOKEN_GRACE_MS = DAY_MS;
const UNDATED_TOKEN_LIFETIME_MS = 30 * DAY_MS;

const savedToken = z.object({
	claimToken: z.string().min(1),
	brokerUri: z.string().min(1),
	expiresAt: z.string(),
});
type SavedClaimToken = z.infer<typeof savedToken>;

const tokenId = (claimToken: string) =>
	createHash("sha256").update(claimToken).digest("hex");

export function parseSavedClaimToken(
	text: string,
): SavedClaimToken | undefined {
	try {
		return savedToken.parse(JSON.parse(text));
	} catch {
		return undefined;
	}
}

export const isSavedClaimToken = (source: string) => SAVED_TOKEN.test(source);

export async function readSavedClaimToken(
	home: string,
	source: string,
): Promise<string> {
	const id = SAVED_TOKEN.exec(source)?.[1];
	const text = await readFile(
		join(home, TOKENS_DIRECTORY, `${id}.token`),
		"utf8",
	).catch(() => "");
	const claimToken = parseSavedClaimToken(text)?.claimToken ?? text.trim();
	if (tokenId(claimToken) !== id)
		throw new Error("this HoBo home holds no usable claim token with that id");
	return text.trim();
}

export async function forgetClaimToken(home: string, claimToken: string) {
	await rm(join(home, TOKENS_DIRECTORY, `${tokenId(claimToken)}.token`), {
		force: true,
	}).catch(() => undefined);
}

export async function forgetExpiredClaimTokens(
	home: string | undefined,
	nowMs: number,
) {
	if (home === undefined) return;
	const directory = join(home, TOKENS_DIRECTORY);
	const names = await readdir(directory).catch(() => []);
	await Promise.all(
		names
			.filter((name) => TOKEN_FILE.test(name))
			.map(async (name) => {
				const file = join(directory, name);
				const { mtimeMs } = await lstat(file);
				const expiresAtMs = Date.parse(
					parseSavedClaimToken(await readFile(file, "utf8"))?.expiresAt ?? "",
				);
				const deleteAfterMs = Number.isNaN(expiresAtMs)
					? mtimeMs + UNDATED_TOKEN_LIFETIME_MS
					: expiresAtMs + EXPIRED_TOKEN_GRACE_MS;
				if (deleteAfterMs < nowMs) await rm(file, { force: true });
			}),
	).catch(() => undefined);
}

export function withholdClaimToken<T>(
	shown: T,
	{
		claimToken,
		claimUrl,
	}: Pick<AnonymousSessionResult, "claimToken" | "claimUrl">,
): T {
	const secrets = [claimUrl, claimToken, encodeURIComponent(claimToken)].filter(
		(secret) => secret.length > 0,
	);
	const withhold = (text: string) =>
		secrets.reduce(
			(shorter, secret) => shorter.replaceAll(secret, "[claim token withheld]"),
			text,
		);
	return JSON.parse(JSON.stringify(shown), (_key, value) => {
		if (isJsonString(value)) return withhold(value);
		if (!isJsonObject(value)) return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [withhold(key), entry]),
		);
	});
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
		if (!(await lstat(directory)).isDirectory())
			throw new Error("the token directory is a link");
		await chmod(directory, 0o700);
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

export function lostClaimToken(expiresAt: string): CommandResult {
	return {
		ok: false,
		status: "error",
		code: "HOBO_UP_CLAIM_TOKEN_LOST",
		message: `hobo up: the owner's claim token could not be saved, so the launch stopped before placing the Bindle. The broker may keep an empty temporary deployment until ${expiresAt}. Nobody can claim it.`,
		remediation: [
			"Free disk space in this session's HoBo home, then run `hobo up` again.",
		],
		data: { command: "up", expiresAt },
	};
}

export async function saveOwnerClaimToken(
	home: string,
	brokerUri: string,
	{
		claimToken,
		expiresAt,
	}: Pick<AnonymousSessionResult, "claimToken" | "expiresAt">,
): Promise<string | undefined> {
	const id = tokenId(claimToken);
	const file = join(home, TOKENS_DIRECTORY, `${id}.token`);
	const draft = `${file}.${randomUUID()}`;
	const record: SavedClaimToken = { claimToken, brokerUri, expiresAt };
	const claimCommand = `hobo claim <account> --broker ${quoteShellString(brokerUri)} --token-file saved:${id}`;
	try {
		await writeFile(draft, `${JSON.stringify(record)}\n`, {
			mode: 0o600,
			flag: "wx",
			flush: true,
		});
		await rename(draft, file);
	} catch {
		await rm(draft, { force: true }).catch(() => undefined);
		return readSavedClaimToken(home, `saved:${id}`).then(
			() => claimCommand,
			() => undefined,
		);
	}
	return claimCommand;
}

export function sameBroker(left: string, right: string): boolean {
	try {
		return normalizeBrokerUri(left) === normalizeBrokerUri(right);
	} catch {
		return false;
	}
}
