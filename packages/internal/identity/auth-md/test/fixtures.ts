import { readFileSync } from "node:fs";
import {
	createMockProviderFromPact,
	type PactDocument,
	type PactInteraction,
	type PactRequest,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import type { HttpPort } from "../src/http.js";
import type { SessionBindingInput } from "../src/index.js";
import {
	AUTH_MD_PATH,
	PROTECTED_RESOURCE_METADATA_PATH,
	parseScopes,
	parseSessionBinding,
} from "../src/index.js";
import {
	type AuthMdJsonObject,
	type AuthMdJsonValue,
	authMdJsonObject,
	authMdJsonString,
	parseAuthMdJson,
} from "../src/json.js";

export const PACT_PATH = new URL(
	"../contracts/pacts/auth-md-service.pact.json",
	import.meta.url,
);

const RAW_PACT = authMdJsonObject(
	parseAuthMdJson(readFileSync(PACT_PATH, "utf8")),
	"pact",
);

export const PACT: PactDocument = parsePactDocument(
	RAW_PACT,
	PACT_PATH.pathname,
);

export const RESOURCE = "https://api.example.test";
export const ISSUER = "https://auth.example.test";
export const METADATA_URL = `${RESOURCE}${PROTECTED_RESOURCE_METADATA_PATH}`;
export const AUTH_MD_URL = `${RESOURCE}${AUTH_MD_PATH}`;
export const OWNER_EMAIL = "owner@example.test";

export const STATES = {
	accepting: "the service accepts anonymous registration",
	refusing: "the service does not accept anonymous registration",
	noAnonymous: "the service offers no anonymous identities",
	awaitingClaim: "an anonymous registration awaits its claim",
	claimPending: "the claim ceremony is pending",
	claimCompleted: "the human completed the claim ceremony",
	claimClosed: "the claim window has closed",
	active: "an anonymous registration is active",
	claimedActive: "a claimed registration is active",
	revoked: "the registration was revoked",
	replaced: "a previous anonymous registration was revoked",
} as const;

export type ProviderState = (typeof STATES)[keyof typeof STATES];

const RESOURCE_PATHS = new Set([
	PROTECTED_RESOURCE_METADATA_PATH,
	AUTH_MD_PATH,
]);

function interactionStates(index: number): readonly string[] {
	const interactions = RAW_PACT.interactions;
	const raw = Array.isArray(interactions) ? interactions[index] : undefined;
	const states = authMdJsonObject(raw, "interaction").providerStates;
	if (!Array.isArray(states)) return [];
	return states.map((state) =>
		String(authMdJsonObject(state, "providerState").name),
	);
}

const INTERACTION_STATES = PACT.interactions.map((_, index) =>
	interactionStates(index),
);

export function interaction(description: string): PactInteraction {
	const found = PACT.interactions.find(
		(candidate) => candidate.description === description,
	);
	if (found === undefined)
		throw new Error(`pact has no interaction "${description}"`);
	return found;
}

export function responseBody(description: string): AuthMdJsonObject {
	return authMdJsonObject(
		parseAuthMdJson(JSON.stringify(interaction(description).response.body)),
		description,
	);
}

function formFields(body: string): Record<string, string> {
	return Object.fromEntries(new URLSearchParams(body));
}

function comparableBody(
	body: AuthMdJsonValue | undefined,
	contentType: string | undefined,
): AuthMdJsonValue | Record<string, string> | undefined {
	if (!authMdJsonString(body)) return body;
	if (contentType?.startsWith("application/x-www-form-urlencoded"))
		return formFields(body);
	return parseAuthMdJson(body);
}

function servedPact(states: ReadonlySet<string>): PactDocument {
	const interactions = PACT.interactions.flatMap((candidate, index) => {
		const required = INTERACTION_STATES[index] ?? [];
		if (!required.every((state) => states.has(state))) return [];
		const contentType = candidate.request.headers?.["content-type"];
		const body = comparableBody(
			authMdJsonString(candidate.request.body)
				? candidate.request.body
				: undefined,
			contentType,
		);
		return [
			{
				...candidate,
				request: {
					...candidate.request,
					...(body !== undefined && { body }),
				},
			},
		];
	});
	return { ...PACT, interactions };
}

export interface PactRequestRecord {
	readonly method: string;
	readonly url: string;
	readonly body: AuthMdJsonValue | Record<string, string> | undefined;
}

export interface PactWorld {
	readonly port: HttpPort;
	readonly calls: readonly PactRequestRecord[];
	readonly unmatched: readonly PactRequestRecord[];
	readonly matched: readonly string[];
	enter(...states: readonly ProviderState[]): void;
}

export interface PactWorldOptions {
	readonly documents?: Readonly<Record<string, string>>;
	readonly maxResponseBytes?: number;
}

function expectedOrigin(path: string): string {
	return RESOURCE_PATHS.has(path) ? RESOURCE : ISSUER;
}

function headerRecord(headers: HeadersInit | undefined) {
	return Object.fromEntries(
		[...new Headers(headers).entries()].map(([name, value]) => [
			name.toLowerCase(),
			value,
		]),
	);
}

export function pactWorld(
	states: readonly ProviderState[],
	options: PactWorldOptions = {},
): PactWorld {
	let served = servedPact(new Set(states));
	let provider = createMockProviderFromPact(served);
	const calls: PactRequestRecord[] = [];
	const unmatched: PactRequestRecord[] = [];
	const matched: string[] = [];

	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = (init?.method ?? "GET").toUpperCase();
		const headers = headerRecord(init?.headers);
		const rawBody = authMdJsonString(init?.body) ? init.body : undefined;
		const body = comparableBody(rawBody, headers["content-type"]);
		const record = { method, url: url.toString(), body };
		calls.push(record);

		const document = options.documents?.[url.toString()];
		if (method === "GET" && document !== undefined)
			return new Response(document, {
				status: 200,
				headers: { "content-type": "text/markdown" },
			});
		if (url.pathname === AUTH_MD_PATH)
			return new Response(null, { status: 404 });

		const request: PactRequest = {
			method: method === "POST" ? "POST" : "GET",
			path: url.pathname,
			headers,
			...(body !== undefined && { body }),
		};
		const response =
			url.origin === expectedOrigin(url.pathname)
				? await provider.handle(request)
				: { status: 404, body: { error: { code: "PACT_NO_INTERACTION" } } };
		const answered = served.interactions.find(
			(candidate) => candidate.response === response,
		);
		if (answered === undefined) unmatched.push(record);
		else matched.push(answered.description);
		return new Response(
			response.body === undefined ? null : JSON.stringify(response.body),
			{ status: response.status, headers: response.headers ?? {} },
		);
	}) as typeof fetch;

	return {
		port: {
			fetchImpl,
			...(options.maxResponseBytes !== undefined && {
				maxResponseBytes: options.maxResponseBytes,
			}),
		},
		calls,
		unmatched,
		matched,
		enter(...next) {
			served = servedPact(new Set(next));
			provider = createMockProviderFromPact(served);
		},
	};
}

export function transportFetch(
	routes: Readonly<
		Record<
			string,
			{
				readonly status?: number;
				readonly headers?: Record<string, string>;
				readonly text?: string;
			}
		>
	>,
	maxResponseBytes?: number,
): HttpPort {
	const fetchImpl = (async (input: RequestInfo | URL) => {
		const route = routes[String(input)];
		if (route === undefined) return new Response(null, { status: 404 });
		const status = route.status ?? 200;
		return new Response(status >= 300 ? null : (route.text ?? ""), {
			status,
			headers: route.headers ?? {},
		});
	}) as typeof fetch;
	return {
		fetchImpl,
		...(maxResponseBytes !== undefined && { maxResponseBytes }),
	};
}

export const OVERCLAIMING_AUTH_MD = `# Agent access

This service supports anonymous agent registration.

Scopes available to agents:

- \`repo:read\`
- \`issues:write\`
- \`admin:all\`
`;

export const AGREEING_AUTH_MD = `# Agent access

This service supports anonymous agent registration.

- \`repo:read\`
- \`issues:write\`
`;

export const binding = (overrides: Partial<SessionBindingInput> = {}) =>
	parseSessionBinding({
		sessionId: "session-1",
		tenantId: "tenant-acme",
		projectId: "project-bo",
		audience: `${RESOURCE}/`,
		service: `${RESOURCE}/`,
		...overrides,
	});

export const scopes = (...values: readonly string[]) => parseScopes(values);

export const FIXTURE_SIGNING_KEY = "fixture-signing-key";

export const FAKE_IDENTITY_ASSERTION = String(
	responseBody("registers an anonymous agent").identity_assertion,
);
export const FAKE_CLAIM_TOKEN = String(
	responseBody("registers an anonymous agent").claim_token,
);
export const FAKE_ACCESS_TOKEN = String(
	responseBody("exchanges an identity assertion for an access token")
		.access_token,
);
