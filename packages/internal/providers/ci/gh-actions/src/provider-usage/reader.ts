import type { z } from "zod";
import type { UsageSyncProvider } from "./subscription.js";

export type UsageWindow = Readonly<{ startMs: number; endMs: number }>;

export type UsageReadRequest = Readonly<{
	window: UsageWindow;
	token: string;
	region: string | undefined;
}>;

export interface ProviderUsageReader {
	readonly provider: UsageSyncProvider;
	readonly source: string;
	spentUsd(request: UsageReadRequest): Promise<number | undefined>;
}

export type UsageHttpDeps = Readonly<{
	fetch: typeof fetch;
	timeoutMs: number;
}>;

export const PROVIDER_USAGE_TIMEOUT_MS = 10_000;

type UsageRequestInit = Readonly<{
	method: "GET" | "POST";
	headers: ReadonlyMap<string, string>;
	body: string | undefined;
}>;

async function readReply<T>(
	deps: UsageHttpDeps,
	url: string,
	init: UsageRequestInit,
	parse: (text: string) => T | undefined,
): Promise<T | undefined> {
	const request: RequestInit = {
		method: init.method,
		headers: Object.fromEntries(init.headers),
		redirect: "error",
		signal: AbortSignal.timeout(deps.timeoutMs),
	};
	if (init.body !== undefined) request.body = init.body;
	try {
		const response = await deps.fetch(url, request);
		if (!response.ok) return undefined;
		return parse(await response.text());
	} catch {
		return undefined;
	}
}

export async function readJson<T>(
	deps: UsageHttpDeps,
	url: string,
	init: UsageRequestInit,
	reply: z.ZodType<T>,
): Promise<T | undefined> {
	return readReply(deps, url, init, (text) => {
		const parsed = reply.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : undefined;
	});
}

export async function readJsonLines<T>(
	deps: UsageHttpDeps,
	url: string,
	init: UsageRequestInit,
	line: z.ZodType<T>,
): Promise<readonly T[] | undefined> {
	return readReply(deps, url, init, (text) => {
		const rows = text
			.split("\n")
			.filter((row) => row.trim() !== "")
			.map((row) => line.safeParse(JSON.parse(row)));
		return rows.every((row) => row.success)
			? rows.map((row) => row.data)
			: undefined;
	});
}

export function usableUsd(usd: number): number | undefined {
	return Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}
