import { isJsonObject, isJsonString } from "@hobo/core/json";
import { isLoopbackHost } from "@hobo/core/loopback";

export const HOBO_ENV_HEADER_PREFIX = "x-hobo-env-";
export const HOBO_BINDLE_ENV_HEADER = "x-hobo-bindle-env";

function portOf(authority: string): number {
	return Number(authority.slice(authority.lastIndexOf(":") + 1));
}

function bindleEnvEntries(raw: string | null): [string, string][] {
	if (raw === null) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isJsonObject(parsed)) return [];
		return Object.entries(parsed).flatMap(([key, value]) =>
			isJsonString(value) ? [[key, value] satisfies [string, string]] : [],
		);
	} catch {
		return [];
	}
}

export function meshEnvFrom(
	request: Request,
): Readonly<Record<string, string>> {
	const authority = new URL(request.url).host;
	if (!isLoopbackHost(authority, portOf(authority))) return {};
	const perKey = [...request.headers]
		.filter(([name]) => name.startsWith(HOBO_ENV_HEADER_PREFIX))
		.flatMap(([name, value]) => {
			const key = name.slice(HOBO_ENV_HEADER_PREFIX.length);
			return [
				[key.toUpperCase(), value],
				[key, value],
			] satisfies [string, string][];
		});
	return Object.fromEntries([
		...bindleEnvEntries(request.headers.get(HOBO_BINDLE_ENV_HEADER)),
		...perKey,
	]);
}
