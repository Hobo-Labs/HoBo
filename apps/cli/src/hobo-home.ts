import { userInfo } from "node:os";
import { resolve } from "node:path";
import { HoboHomeUnavailable, resolveHoboHome } from "@hobo/core/hobo-home";

export function defaultHoboHome(env: NodeJS.ProcessEnv = process.env): string {
	return resolveHoboHome(env);
}

export function accountHoboHome(): string | undefined {
	try {
		return resolveHoboHome({}, () => userInfo().homedir);
	} catch {
		return undefined;
	}
}

export function isDefaultHome(
	hoboHome: string,
	env: NodeJS.ProcessEnv,
): boolean {
	try {
		return resolve(hoboHome) === resolve(defaultHoboHome(env));
	} catch (error) {
		if (error instanceof HoboHomeUnavailable) return false;
		throw error;
	}
}
