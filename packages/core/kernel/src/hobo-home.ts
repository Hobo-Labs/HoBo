import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";

export const HOBO_HOME_DIRNAME = ".hobo";

export type HoboHomeEnv = Readonly<Record<string, string | undefined>>;

export type AccountHome = () => string;

export class HoboHomeUnavailable extends Error {
	readonly code = "HOBO_HOME_UNAVAILABLE";

	constructor(
		reason: string,
		options: { readonly cause?: unknown; readonly remedy?: string } = {},
	) {
		super(
			`cannot use a HoBo home: ${reason}; ${options.remedy ?? "set HOBO_HOME or HOME"}`,
			options.cause === undefined ? undefined : { cause: options.cause },
		);
		this.name = "HoboHomeUnavailable";
	}
}

export function resolveHoboHome(
	env: HoboHomeEnv = process.env,
	account: AccountHome = homedir,
): string {
	const explicit = env.HOBO_HOME?.trim();
	if (explicit !== undefined && explicit.length > 0)
		return absoluteHoboHome(explicit, env, account);
	return join(userHome(env, account), HOBO_HOME_DIRNAME);
}

function absoluteHoboHome(
	value: string,
	env: HoboHomeEnv,
	account: AccountHome,
): string {
	const tilde =
		value === "~" || value.startsWith("~/") || value.startsWith(`~${sep}`);
	const expanded = tilde ? join(userHome(env, account), value.slice(1)) : value;
	if (!isAbsolute(expanded))
		throw new HoboHomeUnavailable(
			`HOBO_HOME must be an absolute path (got ${JSON.stringify(value)})`,
			{ remedy: "set HOBO_HOME to an absolute path, or unset it" },
		);
	return expanded;
}

function userHome(env: HoboHomeEnv, account: AccountHome): string {
	const named = (
		process.platform === "win32" ? env.USERPROFILE : env.HOME
	)?.trim();
	if (named !== undefined && named.length > 0) return named;
	try {
		return account();
	} catch (error) {
		throw new HoboHomeUnavailable(
			"HOBO_HOME and HOME are unset and this account has no home directory",
			{ cause: error },
		);
	}
}

export function ensureHoboHome(home: string): string {
	try {
		mkdirSync(home, { recursive: true, mode: 0o700 });
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "";
		throw new HoboHomeUnavailable(
			`cannot create ${home} (${code || String(error)})`,
			{ cause: error, remedy: "set HOBO_HOME to a directory you can write" },
		);
	}
	return home;
}

export function prepareHoboHome(
	env: HoboHomeEnv = process.env,
	account: AccountHome = homedir,
): string {
	return ensureHoboHome(resolveHoboHome(env, account));
}
