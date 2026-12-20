import { readFileSync } from "node:fs";
import type { JsonValue } from "@bufbuild/protobuf";
import {
	createMockProviderFromPact,
	type PactDocument,
	type PactRequest,
	parsePactDocument,
} from "@hobo/testing-contract-harness";

const AUTH_MD_SERVICE_PACT_PATH = new URL(
	"../../../../../identity/auth-md/contracts/pacts/auth-md-service.pact.json",
	import.meta.url,
);

const RAW_PACT: {
	readonly interactions: readonly {
		readonly description: string;
		readonly providerStates?: readonly { readonly name: string }[];
		readonly response: {
			readonly body?: {
				readonly claim_attempt?: { readonly verification_uri?: string };
			};
		};
	}[];
} = JSON.parse(readFileSync(AUTH_MD_SERVICE_PACT_PATH, "utf8"));

const PACT: PactDocument = parsePactDocument(
	JSON.parse(readFileSync(AUTH_MD_SERVICE_PACT_PATH, "utf8")),
	AUTH_MD_SERVICE_PACT_PATH.pathname,
);

export const AUTH_MD_RESOURCE = "https://api.example.test";
export const AUTH_MD_ISSUER = "https://auth.example.test";

export const AUTH_MD_STATES = {
	accepting: "the service accepts anonymous registration",
	awaitingClaim: "an anonymous registration awaits its claim",
	noAnonymous: "the service offers no anonymous identities",
} as const;

type AuthMdState = (typeof AUTH_MD_STATES)[keyof typeof AUTH_MD_STATES];

const RESOURCE_PATHS = new Set([
	"/.well-known/oauth-protected-resource",
	"/auth.md",
]);

function interactionsIn(states: ReadonlySet<string>): PactDocument {
	return {
		...PACT,
		interactions: PACT.interactions.filter((_, index) =>
			(RAW_PACT.interactions[index]?.providerStates ?? []).every((state) =>
				states.has(state.name),
			),
		),
	};
}

export function claimAttemptVerificationUri(description: string): string {
	const uri = RAW_PACT.interactions.find(
		(candidate) => candidate.description === description,
	)?.response.body?.claim_attempt?.verification_uri;
	if (uri === undefined)
		throw new Error(
			`auth.md pact interaction "${description}" has no claim attempt`,
		);
	return uri;
}

export function authMdService(states: readonly AuthMdState[]) {
	const served = interactionsIn(new Set(states));
	const provider = createMockProviderFromPact(served);
	const matched: string[] = [];
	const unmatched: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(
			input instanceof Request
				? input.url
				: input instanceof URL
					? input.href
					: input,
		);
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET" && url.pathname === "/auth.md")
			return new Response(null, { status: 404 });
		const headers = Object.fromEntries(
			[...new Headers(init?.headers).entries()].map(([name, value]) => [
				name.toLowerCase(),
				value,
			]),
		);
		const body: JsonValue | undefined =
			init?.body === undefined || init.body === null
				? undefined
				: JSON.parse(String(init.body));
		const request: PactRequest = {
			method: method === "POST" ? "POST" : "GET",
			path: url.pathname,
			headers,
			...(body !== undefined && { body }),
		};
		const expectedOrigin = RESOURCE_PATHS.has(url.pathname)
			? AUTH_MD_RESOURCE
			: AUTH_MD_ISSUER;
		const response =
			url.origin === expectedOrigin
				? await provider.handle(request)
				: { status: 404, body: { error: { code: "PACT_NO_INTERACTION" } } };
		const answered = served.interactions.find(
			(candidate) => candidate.response === response,
		);
		if (answered === undefined) unmatched.push(`${method} ${url.href}`);
		else matched.push(answered.description);
		return new Response(
			response.body === undefined ? null : JSON.stringify(response.body),
			{
				status: response.status,
				headers: { "content-type": "application/json" },
			},
		);
	};
	return { port: { fetchImpl }, matched, unmatched };
}
