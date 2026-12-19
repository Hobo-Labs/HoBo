import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { JsonValue, TransportRequest } from "@hobo/core";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { expect } from "vitest";
import {
	createGithubReleaseSource,
	type GithubReleaseSourceOptions,
} from "../../src/release-assets.js";

export const RELEASE_API = "https://api.github.com/repos/north/shop";
export const RELEASE_CDN =
	"https://release-assets.githubusercontent.com/github-production-release-asset/42/item";
export const RELEASE_SIGNATURE = "7d1f0c2e-fixture-signature";
export const RELEASE_REF = "github-app://north/shop";

const TOKEN_PLACEHOLDER = "Bearer <github-token>";
const SIGNED_CDN = `${RELEASE_CDN}?sig=${RELEASE_SIGNATURE}`;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const PACT_URL = new URL(
	"../../contracts/provider-github-releases.pact.json",
	import.meta.url,
);

function objectOf(value: JsonValue | undefined): JsonObject | undefined {
	return isJsonObject(value) ? value : undefined;
}

function withQueryInPath(interaction: JsonValue): JsonValue {
	const record = objectOf(interaction);
	const recorded = objectOf(record?.request);
	if (!record || !recorded) return interaction;
	const { query, ...request } = recorded;
	return {
		...record,
		request: isJsonString(query)
			? { ...request, path: `${String(request.path)}?${query}` }
			: request,
	};
}

function loadReleasesPact(): PactDocument {
	const raw: JsonValue = JSON.parse(readFileSync(PACT_URL, "utf8"));
	const document = objectOf(raw);
	if (!document || !isJsonArray(document.interactions))
		throw new Error(`release world: ${PACT_URL.pathname} is not a pact`);
	return parsePactDocument(
		{ ...document, interactions: document.interactions.map(withQueryInPath) },
		PACT_URL.pathname,
	);
}

export const RELEASES_PACT = loadReleasesPact();

export function releaseInteraction(description: string) {
	const interaction = RELEASES_PACT.interactions.find(
		(candidate) => candidate.description === description,
	);
	if (!interaction)
		throw new Error(`release world: no interaction ${description}`);
	return interaction;
}

function scenarioPath(url: string): string {
	if (url === SIGNED_CDN) return RELEASE_CDN;
	return url.startsWith(RELEASE_API)
		? url.slice(RELEASE_API.length)
		: "unexpected";
}

function pactSelector(url: string): string {
	const parsed = new URL(url);
	return `GET ${parsed.pathname}${parsed.search}`;
}

function bytesOf(body: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(body, (character) => {
		const code = character.charCodeAt(0);
		if (code > 0xff)
			throw new Error("release world: binary bodies are Latin-1 strings");
		return code;
	});
}

export function releaseWorld(
	overrides: Partial<GithubReleaseSourceOptions> = {},
) {
	const token = randomUUID();
	const headers: string[] = [];
	const paths: string[] = [];
	const opened: PactWorld[] = [];
	const answers = new Map<string, string[]>();
	const failures = new Map<string, Error>();
	const stalls = new Map<string, number>();
	let cancelled = false;

	function served(path: string): string | undefined {
		const queue = answers.get(path);
		if (!queue) return undefined;
		return queue.length > 1 ? queue.shift() : queue[0];
	}

	function body(path: string, status: number, received: Headers, text: string) {
		if (NULL_BODY_STATUSES.has(status)) return null;
		const octets =
			received.get("content-type") === "application/octet-stream"
				? bytesOf(text)
				: undefined;
		const stallAfter = stalls.get(path);
		if (stallAfter === undefined) return octets ?? text;
		const head = (octets ?? new TextEncoder().encode(text)).slice(
			0,
			stallAfter,
		);
		return new ReadableStream<Uint8Array>({
			start(control) {
				control.enqueue(head);
			},
			cancel() {
				cancelled = true;
			},
		});
	}

	const fetchImpl: typeof fetch = async (input, init) => {
		const url = String(input);
		const sent = new Headers(init?.headers);
		const authorization = sent.get("authorization");
		headers.push(
			[
				init?.method,
				init?.redirect,
				sent.get("accept"),
				authorization === null
					? "anonymous"
					: authorization === `Bearer ${token}`
						? "installation"
						: "other",
			].join(" "),
		);
		const path = scenarioPath(url);
		paths.push(path);
		const failure = failures.get(path);
		if (failure) {
			failures.delete(path);
			throw failure;
		}
		const description = served(path);
		const world = pactBackedTransport(
			RELEASES_PACT,
			description === undefined
				? {}
				: {
						lifecycle: {
							initial: "scenario",
							created: "scenario",
							creates: [],
							answers: { scenario: { [pactSelector(url)]: description } },
							transitions: {},
						},
					},
		);
		opened.push(world);
		const forwarded: Record<string, string> = {};
		sent.forEach((value, key) => {
			forwarded[key] =
				key === "authorization" && value === `Bearer ${token}`
					? TOKEN_PLACEHOLDER
					: value;
		});
		const response = await world.transport({
			method: (init?.method ?? "GET") as TransportRequest["method"],
			url,
			headers: forwarded,
			timeoutMs: 5_000,
			maxResponseBytes: 256 * 1024,
		});
		const received = new Headers(response.headers as HeadersInit);
		return new Response(body(path, response.status, received, response.body), {
			status: response.status,
			headers: received,
		});
	};

	const source = createGithubReleaseSource({
		credentialRef: RELEASE_REF,
		repositoryId: "42",
		installationId: 90,
		resolveInstallation: async (credentialRef) => ({
			credentialRef,
			installationId: 90,
			contents: "read",
			token,
		}),
		fetchImpl,
		...overrides,
	});
	const written: number[] = [];
	const outcomes: string[] = [];
	function sink() {
		return new WritableStream<Uint8Array>({
			write(chunk) {
				written.push(...chunk);
			},
			abort() {
				outcomes.push("aborted");
			},
			close() {
				outcomes.push("committed");
			},
		});
	}
	return {
		source,
		paths,
		headers,
		signature: RELEASE_SIGNATURE,
		token,
		written,
		outcomes,
		sink,
		answer(path: string, ...descriptions: string[]) {
			for (const description of descriptions) releaseInteraction(description);
			answers.set(path, descriptions);
		},
		failNext(path: string, error: Error) {
			failures.set(path, error);
		},
		stallAfter(path: string, bytes: number) {
			stalls.set(path, bytes);
		},
		cancelled: () => cancelled,
		calls: () => opened.flatMap((world) => world.calls),
		assertPactHonoured() {
			for (const world of opened) {
				expect(world.countUnmatched()).toBe(0);
				expect(world.fidelityViolations()).toEqual([]);
			}
		},
	};
}
