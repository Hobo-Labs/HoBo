import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { parseJsonValue } from "./json.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";

export const OWNER_INSTALLATION_CHECKS = 5;
export type OwnerAppAccess =
	| "authorized"
	| "install"
	| "authorize"
	| "suspended"
	| "denied"
	| "expired"
	| "configuration"
	| "unsupported"
	| "transient";

export type InstallationRecheck = Exclude<
	OwnerAppAccess,
	"authorized" | "denied" | "expired" | "configuration" | "unsupported"
>;

function deviceFailure(error: string): OwnerAppAccess {
	switch (error) {
		case "device_flow_disabled":
			return "unsupported";
		case "access_denied":
			return "denied";
		case "expired_token":
		case "incorrect_device_code":
			return "expired";
		case "incorrect_client_credentials":
		case "redirect_uri_mismatch":
		case "invalid_grant_type":
		case "unsupported_grant_type":
			return "configuration";
		default:
			return "transient";
	}
}
const grant = z.object({
	device_code: z.string().min(1).max(1024),
	user_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u),
	verification_uri: z.literal("https://github.com/login/device"),
	expires_in: z.number().int().positive().max(1800),
	interval: z.number().int().min(1).max(60).default(5),
});
const refusal = z.object({
	error: z.string().max(100),
	interval: z.number().int().min(1).max(120).optional(),
});
const approval = z.object({
	access_token: z.string().regex(/^[A-Za-z0-9_.-]{1,4096}$/u),
	token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
});
const total = z.number().int().nonnegative();
const installations = z.object({
	total_count: total,
	installations: z
		.array(
			z.object({
				id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
				account: z.object({ login: z.string() }),
				client_id: z.string().optional(),
				suspended_at: z.string().nullable(),
			}),
		)
		.max(100),
});
const repositories = z.object({
	total_count: total,
	repositories: z.array(z.object({ full_name: z.string() })).max(100),
});
type Transport = (url: string, init: RequestInit) => Promise<Response>;

async function json(response: Response, limit = 16384) {
	const reader = response.body?.getReader();
	if (!reader) throw Error();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) break;
			size += part.value.byteLength;
			if (size > limit) {
				void reader.cancel().catch(() => undefined);
				throw Error();
			}
			chunks.push(part.value);
		}
		if (size === 0) return undefined;
		return parseJsonValue(Buffer.concat(chunks).toString("utf8"));
	} finally {
		reader.releaseLock();
	}
}

function refusedPollRetryDelay(response: Response, now: number) {
	const { headers, status } = response;
	const retry = headers.get("retry-after");
	const exhausted = headers.get("x-ratelimit-remaining") === "0";
	if (status !== 429 && !(status === 403 && (retry !== null || exhausted)))
		return;
	if (headers.has("x-github-sso")) return;
	const reset = exhausted ? headers.get("x-ratelimit-reset") : null;
	if (reset !== null && !/^\d+$/u.test(reset)) return;
	let wait = reset === null ? 0 : Number(reset) * 1000 - now;
	if (retry !== null) {
		const delayMs = /^\d+$/u.test(retry)
			? Number(retry) * 1000
			: Date.parse(retry) - now;
		if (
			!Number.isFinite(delayMs) ||
			(!/^\d+$/u.test(retry) && new Date(now + delayMs).toUTCString() !== retry)
		)
			return;
		wait = Math.max(wait, delayMs);
	}
	return wait > 0 ? wait : 60000;
}

async function installationAccess(
	get: (path: string) => Promise<Response>,
	clientId: string,
	repository: string,
): Promise<OwnerAppAccess> {
	const target = repository.toLowerCase();
	const account = target.split("/")[0];
	let path = "/user/installations";
	for (let page = 1; page <= 10; page++) {
		const response = await get(`${path}?per_page=100&page=${page}`);
		if (response.status === 401) return "expired";
		if (
			response.status === 403 &&
			response.headers.get("x-ratelimit-remaining") !== "0" &&
			!response.headers.has("retry-after")
		)
			return "authorize";
		if (response.headers.has("x-github-sso") && response.status === 200)
			return "authorize";
		if (response.status !== 200) return "transient";
		const body = await json(response, 2_097_152);
		if (path === "/user/installations") {
			const result = installations.parse(body);
			const match = result.installations.find(
				(row) =>
					row.account.login.toLowerCase() === account &&
					(!row.client_id || row.client_id === clientId),
			);
			if (match) {
				if (match.suspended_at !== null) return "suspended";
				path = `/user/installations/${match.id}/repositories`;
				page = 0;
				continue;
			}
			if (result.total_count <= (page - 1) * 100 + result.installations.length)
				return "install";
			if (result.installations.length !== 100) return "transient";
		} else {
			const result = repositories.parse(body);
			if (
				result.repositories.some(
					(row) => row.full_name.toLowerCase() === target,
				)
			)
				return "authorized";
			if (result.total_count <= (page - 1) * 100 + result.repositories.length)
				return "authorize";
			if (result.repositories.length !== 100) return "transient";
		}
	}
	return "transient";
}

export async function checkOwnerAppAccess(
	clientId: string,
	repository: string,
	signal: AbortSignal,
	present: (userCode: string) => Promise<void>,
	{
		request = fetch,
		recheck,
		now = Date.now,
		sleep = (ms: number) => delay(ms, undefined, { signal }),
	}: {
		request?: Transport;
		recheck?: (state: InstallationRecheck) => Promise<void>;
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
	} = {},
): Promise<OwnerAppAccess> {
	checkOwnerSignal(signal);
	if (
		!/^[A-Za-z0-9._-]{1,100}$/u.test(clientId) ||
		!/^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u.test(repository) ||
		/\/(?:\.|\.\.)$/u.test(repository)
	)
		return "transient";
	const send = async (url: string, init: RequestInit) => {
		checkOwnerSignal(signal);
		const response = await request(url, {
			...init,
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
		});
		checkOwnerSignal(signal);
		if (response.redirected) throw Error();
		return response;
	};
	const post = (path: string, fields: Record<string, string>) =>
		send(`https://github.com/login/${path}`, {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ client_id: clientId, ...fields }),
		});
	try {
		const started = now();
		const init = await post("device/code", {});
		const payload = await json(init);
		const refused = refusal.safeParse(payload).data;
		if (refused && [200, 400, 401, 403].includes(init.status))
			return deviceFailure(refused.error);
		if (init.status !== 200) return "transient";
		const code = grant.parse(payload);
		const deadline = started + code.expires_in * 1000;
		let interval = code.interval * 1000;
		checkOwnerSignal(signal);
		await present(code.user_code);
		checkOwnerSignal(signal);
		let backoff = 0;
		let retries = 0;
		while (now() + Math.max(backoff, interval) < deadline) {
			await sleep(Math.max(backoff, interval));
			backoff = 0;
			checkOwnerSignal(signal);
			if (now() >= deadline) return "expired";
			const response = await post("oauth/access_token", {
				device_code: code.device_code,
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			});
			const body = response.body === null ? undefined : await json(response);
			checkOwnerSignal(signal);
			if (now() >= deadline) return "expired";
			if (response.status === 429 || response.status === 403) {
				const refused = refusal.safeParse(body).data;
				if (refused) return deviceFailure(refused.error);
				const wait = refusedPollRetryDelay(response, now());
				if (wait === undefined || retries >= 2) return "transient";
				retries++;
				backoff = wait;
				continue;
			}
			if (![200, 400, 401].includes(response.status)) return "transient";
			const error = refusal.safeParse(body).data;
			if (error) {
				if (response.status === 200 || response.status === 400) {
					if (error.error === "authorization_pending") continue;
					if (error.error === "slow_down") {
						interval = Math.max(interval + 5000, (error.interval ?? 0) * 1000);
						continue;
					}
				}
				return deviceFailure(error.error);
			}
			if (response.status !== 200) return "transient";
			const token = approval.parse(body);
			for (let attempt = 1; ; attempt++) {
				const result = await installationAccess(
					(path) =>
						send(`https://api.github.com${path}`, {
							method: "GET",
							headers: {
								accept: "application/vnd.github+json",
								authorization: `Bearer ${token.access_token}`,
							},
						}),
					clientId,
					repository,
				).catch((error) => {
					if (error instanceof OwnerDeviceFailure) throw error;
					return "transient" as const;
				});
				checkOwnerSignal(signal);
				if (
					!recheck ||
					attempt >= OWNER_INSTALLATION_CHECKS ||
					(result !== "install" &&
						result !== "authorize" &&
						result !== "suspended" &&
						result !== "transient")
				)
					return result;
				await recheck(result);
				checkOwnerSignal(signal);
			}
		}
		return "expired";
	} catch (error) {
		checkOwnerSignal(signal);
		if (error instanceof OwnerDeviceFailure) throw error;
		return "transient";
	}
}
