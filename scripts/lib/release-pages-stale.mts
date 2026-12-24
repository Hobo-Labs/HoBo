import { setTimeout as delay } from "node:timers/promises";
import {
	isArray,
	isObject,
	isString,
	type Json,
	parseUnknownJson,
} from "./pins-json.ts";
import { anyPathMatchesReleaseHoboFilters } from "./release-path-filters.mts";

export const COMPARE_FILE_LIMIT = 300;

export type PagesComparison =
	| { readonly status: "identical" | "behind" | "diverged" }
	| {
			readonly status: "ahead";
			readonly files: readonly string[];
			readonly truncated: boolean;
	  };

export interface PagesSource {
	deployedMessage(): Promise<string | undefined>;
	compare(base: string, head: string): Promise<PagesComparison | undefined>;
}

export interface PagesDeployDecision {
	readonly deploy: boolean;
	readonly reason: string;
	readonly deployedSha?: string;
}

export function parseDeployedSha(message: string): string | undefined {
	const subject = message.split("\n", 1)[0]?.trim() ?? "";
	const match = /^deploy:.*?\b([0-9a-f]{7,64})$/i.exec(subject);
	return match?.[1]?.toLowerCase();
}

export async function requirePagesDeployedHead(options: {
	readonly head: string;
	readonly source: PagesSource;
}): Promise<void> {
	const message = await options.source.deployedMessage();
	const deployed =
		message === undefined ? undefined : parseDeployedSha(message);
	if (
		!/^[0-9a-f]{40}$/i.test(options.head) ||
		deployed !== options.head.toLowerCase()
	) {
		throw new Error(
			`Pages stable source ${deployed ?? "unverifiable"} does not match ${options.head}`,
		);
	}
}

export async function decidePagesDeploy(options: {
	readonly head: string;
	readonly filters: readonly string[];
	readonly source: PagesSource;
	readonly force?: boolean;
}): Promise<PagesDeployDecision> {
	const { head, filters, source, force = false } = options;
	const message = await source.deployedMessage();
	if (message === undefined) {
		return { deploy: true, reason: "there is no gh-pages branch yet" };
	}
	const deployedSha = parseDeployedSha(message);
	if (!deployedSha) {
		return {
			deploy: true,
			reason: `the gh-pages commit does not name its source commit (${JSON.stringify(message.split("\n", 1)[0] ?? "")})`,
		};
	}
	const comparison = await source.compare(deployedSha, head);
	if (!comparison) {
		return {
			deploy: true,
			deployedSha,
			reason: `gh-pages names ${deployedSha}, which this repository does not have`,
		};
	}
	switch (comparison.status) {
		case "behind":
			return {
				deploy: false,
				deployedSha,
				reason: `gh-pages is already at ${deployedSha}, which is newer than ${head}`,
			};
		case "identical":
			return force
				? {
						deploy: true,
						deployedSha,
						reason: `republishing ${head} on request`,
					}
				: {
						deploy: false,
						deployedSha,
						reason: `gh-pages is already at ${head}`,
					};
		case "diverged":
			return {
				deploy: true,
				deployedSha,
				reason: `gh-pages names ${deployedSha}, which is not in the history of ${head}`,
			};
		case "ahead": {
			if (force) {
				return {
					deploy: true,
					deployedSha,
					reason: `publishing ${head} over ${deployedSha} on request`,
				};
			}
			if (comparison.truncated) {
				return {
					deploy: true,
					deployedSha,
					reason: `gh-pages is at ${deployedSha} and more than ${COMPARE_FILE_LIMIT} files changed since`,
				};
			}
			const relevant = anyPathMatchesReleaseHoboFilters(
				comparison.files,
				filters,
			);
			return relevant
				? {
						deploy: true,
						deployedSha,
						reason: `gh-pages is at ${deployedSha} and release paths changed since`,
					}
				: {
						deploy: false,
						deployedSha,
						reason: `gh-pages is at ${deployedSha} and no release path changed since`,
					};
		}
	}
}

export type PagesApiRequest = (
	url: string,
	headers: Readonly<
		Record<"accept" | "x-github-api-version" | "user-agent", string>
	> & {
		readonly authorization?: string;
	},
) => Promise<{
	readonly status: number;
	readonly text: string;
	readonly headers: Readonly<Record<string, string>>;
}>;

const GITHUB_ATTEMPTS = 6;
const GITHUB_RETRY_BASE_MS = 500;
const GITHUB_BACKOFF_CAP_MS = 30_000;
const PAGES_GATE_BUDGET_MS = 240_000;
const GITHUB_ERROR_SNIPPET_MAX = 200;

const GITHUB_META_HEADERS = [
	"retry-after",
	"x-ratelimit-remaining",
	"x-ratelimit-limit",
	"x-ratelimit-reset",
	"x-ratelimit-resource",
	"x-ratelimit-used",
	"x-github-request-id",
] as const;

const SECRET_RESPONSE_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
]);

export function sanitizeGithubErrorSnippet(text: string): string {
	const redacted = text
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/\bbearer\s+\S+/giu, "[redacted]")
		.replace(/\bgithub_pat_[A-Za-z0-9_]+/gu, "[redacted]")
		.replace(/\bgh[opsur]_[A-Za-z0-9]+/gu, "[redacted]");
	return redacted.length <= GITHUB_ERROR_SNIPPET_MAX
		? redacted
		: redacted.slice(0, GITHUB_ERROR_SNIPPET_MAX);
}

export function githubResponseMeta(
	headers: Readonly<Record<string, string>>,
): string {
	return GITHUB_META_HEADERS.flatMap((name) => {
		const raw = headers[name];
		if (raw === undefined) return [];
		const value = sanitizeGithubErrorSnippet(raw);
		return value === "" ? [] : [`${name}=${value}`];
	}).join(" ");
}

export function formatGithubApiFailure(input: {
	readonly path: string;
	readonly status: number;
	readonly text: string;
	readonly headers: Readonly<Record<string, string>>;
}): string {
	const detail = [
		githubResponseMeta(input.headers),
		sanitizeGithubErrorSnippet(input.text),
	]
		.filter((part) => part !== "")
		.join(" ");
	return detail === ""
		? `GET ${input.path}: HTTP ${input.status}`
		: `GET ${input.path}: HTTP ${input.status} ${detail}`;
}

export function isGithubRateLimited403(input: {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly text: string;
}): boolean {
	if (input.status !== 403) return false;
	if (input.headers["x-ratelimit-remaining"]?.trim() === "0") return true;
	const retryAfter = input.headers["retry-after"]?.trim();
	if (retryAfter !== undefined && retryAfter !== "") return true;
	return /rate limit/iu.test(input.text);
}

export function shouldRetryGithubResponse(input: {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly text: string;
}): boolean {
	if (input.headers["x-github-sso"] !== undefined) return false;
	if (input.status === 429 || (input.status >= 500 && input.status <= 599))
		return true;
	if (input.status === 401 || input.status === 422) return false;
	if (input.status !== 403) return false;
	if (isGithubRateLimited403(input)) return true;
	return input.headers["x-accepted-github-permissions"] === undefined;
}

export function retryDelayMsForGithub(input: {
	readonly attempt: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly baseMs?: number;
	readonly nowMs?: number;
}): number {
	const retryAfter = input.headers["retry-after"]?.trim() ?? "";
	if (/^\d+$/u.test(retryAfter)) {
		return Number(retryAfter) * 1000;
	}
	const rateLimitReset = input.headers["x-ratelimit-reset"]?.trim() ?? "";
	if (
		input.headers["x-ratelimit-remaining"]?.trim() === "0" &&
		/^\d+$/u.test(rateLimitReset)
	) {
		return Math.max(
			0,
			Number(rateLimitReset) * 1000 - (input.nowMs ?? Date.now()),
		);
	}
	const baseMs = input.baseMs ?? GITHUB_RETRY_BASE_MS;
	return Math.min(baseMs * 2 ** (input.attempt - 1), GITHUB_BACKOFF_CAP_MS);
}

function child(value: Json | undefined, key: string, at: string): Json {
	const found = isObject(value) ? value[key] : undefined;
	if (found === undefined) throw new Error(`${at}: missing ${key}`);
	return found;
}

function stringAt(value: Json | undefined, at: string): string {
	if (!isString(value)) throw new Error(`${at}: expected a string`);
	return value;
}

export function parseBranchMessage(json: Json | undefined): string {
	const commit = child(
		child(json, "commit", "branch"),
		"commit",
		"branch.commit",
	);
	return stringAt(child(commit, "message", "branch.commit.commit"), "message");
}

export function parseCommitMessageForBranch(json: Json | undefined): string {
	const commit = child(json, "commit", "commit");
	return stringAt(child(commit, "message", "commit.commit"), "message");
}

const COMPARE_STATUSES = ["ahead", "behind", "identical", "diverged"] as const;
type CompareStatus = (typeof COMPARE_STATUSES)[number];

export interface Comparison {
	readonly status: CompareStatus;
	readonly listed: number;
	readonly paths: readonly string[];
}

export function parseComparison(json: Json | undefined): Comparison {
	const reported = child(json, "status", "compare");
	const status = COMPARE_STATUSES.find((known) => known === reported);
	if (!status)
		throw new Error(`compare: unknown status ${JSON.stringify(reported)}`);
	const files = isObject(json) && "files" in json ? json.files : [];
	if (!isArray(files)) throw new Error("compare: files is not a list");
	const paths = files.flatMap((file, index) => {
		const filename = stringAt(
			child(file, "filename", `files[${index}]`),
			"filename",
		);
		const previous = isObject(file) ? file.previous_filename : undefined;
		return previous === undefined || previous === null
			? [filename]
			: [filename, stringAt(previous, `files[${index}].previous_filename`)];
	});
	return { status, listed: files.length, paths };
}

function copyResponseHeaders(headers: Headers) {
	const copied: Record<string, string> = {};
	headers.forEach((value, key) => {
		const name = key.toLowerCase();
		if (SECRET_RESPONSE_HEADERS.has(name)) return;
		copied[name] = value;
	});
	return copied;
}

function lowercaseHeaders(headers: Readonly<Record<string, string>>) {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		out[key.toLowerCase()] = value;
	}
	return out;
}

class GithubApiError extends Error {
	readonly status: number | undefined;
	readonly headers: Readonly<Record<string, string>> | undefined;
	readonly retriesExhausted: boolean;

	constructor(
		message: string,
		status: number | undefined,
		headers?: Readonly<Record<string, string>>,
		retriesExhausted = false,
	) {
		super(message);
		this.name = "GithubApiError";
		this.status = status;
		this.headers = headers;
		this.retriesExhausted = retriesExhausted;
	}
}

const requestOverHttp: PagesApiRequest = async (url, headers) => {
	const response = await fetch(url, {
		headers,
		signal: AbortSignal.timeout(20_000),
	});
	return {
		status: response.status,
		text: await response.text(),
		headers: copyResponseHeaders(response.headers),
	};
};

export function githubPagesSource(options: {
	readonly repository: string;
	readonly token: string;
	readonly apiUrl?: string | undefined;
	readonly branch?: string;
	readonly request?: PagesApiRequest;
	readonly attempts?: number;
	readonly baseMs?: number;
	readonly deadlineMs?: number;
	readonly sleep?: (ms: number) => Promise<void>;
}): PagesSource {
	const api = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
	const branch = options.branch ?? "gh-pages";
	const request = options.request ?? requestOverHttp;
	const attempts = options.attempts ?? GITHUB_ATTEMPTS;
	const sleep = options.sleep ?? ((ms: number) => delay(ms));
	const deadlineMs =
		options.deadlineMs ?? performance.now() + PAGES_GATE_BUDGET_MS;
	const base = {
		accept: "application/vnd.github+json",
		"x-github-api-version": "2022-11-28",
		"user-agent": "hobo-release-pages-gate",
	};
	const headers = options.token
		? { ...base, authorization: `Bearer ${options.token}` }
		: base;

	async function waitForRetry(
		attempt: number,
		tries: number,
		received: Readonly<Record<string, string>>,
	): Promise<boolean> {
		if (attempt >= tries) return false;
		const waitMs =
			options.baseMs === undefined
				? retryDelayMsForGithub({ attempt, headers: received })
				: retryDelayMsForGithub({
						attempt,
						headers: received,
						baseMs: options.baseMs,
					});
		if (performance.now() + waitMs >= deadlineMs) return false;
		await sleep(waitMs);
		return true;
	}

	async function get<T>(
		path: string,
		parse: (json: Json | undefined) => T,
		tries: number = attempts,
	): Promise<T | undefined> {
		let failure = `GET ${path}: no response`;
		let status: number | undefined;
		let responseHeaders: Readonly<Record<string, string>> | undefined;
		let retriesExhausted = false;
		for (let attempt = 1; attempt <= tries; attempt++) {
			let response: Awaited<ReturnType<PagesApiRequest>>;
			try {
				response = await request(`${api}${path}`, headers);
			} catch (error) {
				status = undefined;
				responseHeaders = undefined;
				retriesExhausted = false;
				const detail = error instanceof Error ? error.message : String(error);
				const snippet = sanitizeGithubErrorSnippet(detail);
				failure =
					snippet === ""
						? `GET ${path}: request failed`
						: `GET ${path}: ${snippet}`;
				if (!(await waitForRetry(attempt, tries, {}))) break;
				continue;
			}
			const received = lowercaseHeaders(response.headers);
			if (response.status === 404) return undefined;
			if (response.status >= 200 && response.status < 300) {
				return parse(parseUnknownJson(JSON.parse(response.text)));
			}
			status = response.status;
			responseHeaders = received;
			failure = formatGithubApiFailure({
				path,
				status: response.status,
				text: response.text,
				headers: received,
			});
			const retry = shouldRetryGithubResponse({
				status: response.status,
				headers: received,
				text: response.text,
			});
			retriesExhausted = retry && attempt >= tries;
			if (!retry || !(await waitForRetry(attempt, tries, received))) break;
		}
		throw new GithubApiError(
			failure,
			status,
			responseHeaders,
			retriesExhausted,
		);
	}

	async function commitMessage(path: string): Promise<string | undefined> {
		try {
			const response = await request(`${api}${path}`, headers);
			if (response.status < 200 || response.status >= 300) return undefined;
			return parseCommitMessageForBranch(
				parseUnknownJson(JSON.parse(response.text)),
			);
		} catch {
			return undefined;
		}
	}

	return {
		async deployedMessage() {
			const branchPath = `/repos/${options.repository}/branches/${encodeURIComponent(branch)}`;
			try {
				return await get(branchPath, parseBranchMessage);
			} catch (error) {
				if (!(error instanceof GithubApiError) || error.status !== 403)
					throw error;
				const retry = shouldRetryGithubResponse({
					status: error.status,
					headers: error.headers ?? {},
					text: error.message,
				});
				if (retry && !error.retriesExhausted) throw error;
				const message = await commitMessage(
					`/repos/${options.repository}/commits/${encodeURIComponent(branch)}`,
				);
				if (message === undefined) throw error;
				return message;
			}
		},
		async compare(base, head) {
			const found = await get(
				`/repos/${options.repository}/compare/${base}...${head}?per_page=1`,
				parseComparison,
			);
			if (!found) return undefined;
			if (found.status !== "ahead") return { status: found.status };
			return {
				status: "ahead",
				files: found.paths,
				truncated: found.listed >= COMPARE_FILE_LIMIT,
			};
		},
	};
}
