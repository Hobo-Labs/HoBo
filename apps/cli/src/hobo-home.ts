import { resolve } from "node:path";
import { HoboHomeUnavailable, resolveHoboHome } from "@hobo/core/hobo-home";

export function defaultHoboHome(env: NodeJS.ProcessEnv = process.env): string {
	return resolveHoboHome(env);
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
