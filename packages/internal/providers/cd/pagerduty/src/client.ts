import type { CredentialResolver } from "@hobo/cd-core";
import { field, list, parseJson } from "@hobo/cd-core/sources";
import type {
	HttpTransport,
	JsonObject,
	JsonValue,
	TransportResponse,
} from "@hobo/core";
import type { ParsedPagerDutyConfig } from "./_generated/cue/pagerduty/parse.js";
import { PagerDutyError } from "./errors.js";

export const PAGERDUTY_HOSTS = Object.freeze({
	us: "api.pagerduty.com",
	eu: "api.eu.pagerduty.com",
});

const CREDENTIAL_SCOPE = "cd-pagerduty";
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export type PagerDutyClientDeps = Readonly<{
	config: ParsedPagerDutyConfig;
	credentials: CredentialResolver;
	http: HttpTransport;
}>;

export type ApiRequest = Readonly<{
	method: "GET" | "POST" | "PUT";
	path: string;
	query?: readonly (readonly [string, string])[];
	body?: JsonObject;
	accept?: readonly number[];
}>;

export type ApiResponse = Readonly<{ status: number; body: JsonValue }>;

export interface PagerDutyClient {
	send(request: ApiRequest): Promise<ApiResponse>;
	all(
		path: string,
		key: string,
		query?: readonly (readonly [string, string])[],
	): Promise<readonly JsonValue[]>;
}

function refuse(status: number, path: string): PagerDutyError {
	const code =
		status === 401 || status === 403
			? "pagerduty-unauthorized"
			: status === 429
				? "pagerduty-rate-limited"
				: status >= 500
					? "pagerduty-unavailable"
					: "pagerduty-request-refused";
	return new PagerDutyError(code, `${path} answered ${status}`, status);
}

export function createPagerDutyClient(d: PagerDutyClientDeps): PagerDutyClient {
	const origin = `https://${PAGERDUTY_HOSTS[d.config.region]}`;

	async function secret(ref: string): Promise<string> {
		const resolved = await d.credentials
			.resolve(ref, CREDENTIAL_SCOPE)
			.catch(() => undefined);
		const token = resolved?.token?.trim();
		if (!token)
			throw new PagerDutyError(
				"pagerduty-credential-unavailable",
				`${ref} has no token`,
			);
		return token;
	}

	async function send(request: ApiRequest): Promise<ApiResponse> {
		const url = new URL(request.path, origin);
		for (const [name, value] of request.query ?? [])
			url.searchParams.append(name, value);
		const headers = {
			accept: "application/vnd.pagerduty+json;version=2",
			authorization: `Token token=${await secret(d.config.credentialRef)}`,
			...(request.body
				? {
						"content-type": "application/json",
						from: await secret(d.config.fromRef),
					}
				: undefined),
		};
		let response: TransportResponse;
		try {
			response = await d.http({
				method: request.method,
				url: url.href,
				headers,
				...(request.body ? { body: JSON.stringify(request.body) } : undefined),
				timeoutMs: TIMEOUT_MS,
				maxResponseBytes: MAX_RESPONSE_BYTES,
			});
		} catch {
			throw new PagerDutyError(
				"pagerduty-unavailable",
				`${request.path} did not answer`,
			);
		}
		const { status } = response;
		if ((status < 200 || status > 299) && !request.accept?.includes(status))
			throw refuse(status, request.path);
		const body = parseJson(response.body);
		if (body === undefined)
			throw new PagerDutyError(
				"pagerduty-response-invalid",
				`${request.path} did not answer with JSON`,
				status,
			);
		return { status, body };
	}

	return Object.freeze({
		send,
		async all(path, key, query = []) {
			const items: JsonValue[] = [];
			for (let page = 0; page < MAX_PAGES; page += 1) {
				const { body } = await send({
					method: "GET",
					path,
					query: [
						...query,
						["limit", String(PAGE_SIZE)],
						["offset", String(page * PAGE_SIZE)],
					],
				});
				if (!Array.isArray(field(body, key)))
					throw new PagerDutyError(
						"pagerduty-response-invalid",
						`${path} has no ${key}`,
					);
				items.push(...list(body, key));
				if (field(body, "more") !== true) return items;
			}
			throw new PagerDutyError(
				"pagerduty-response-invalid",
				`${path} has more than ${MAX_PAGES * PAGE_SIZE} ${key}`,
			);
		},
	} satisfies PagerDutyClient);
}
