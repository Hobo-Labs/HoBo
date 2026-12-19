import type { JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import { githubAppInstallationRef } from "@hobo/secrets-locators/github-app";

// public-contract: the GitHub REST API version header value every request pins.
export const GITHUB_API_VERSION = "2022-11-28";
// public-contract: typed gate when no brokered installation token is available.
export const GITHUB_CREDENTIALS_MISSING = "GITHUB_CREDENTIALS_MISSING";
// public-contract: typed failure for non-2xx GitHub API responses.
export const GITHUB_API_ERROR = "GITHUB_API_ERROR";

const DEFAULT_BASE_URL = "https://api.github.com";
const PACKAGE_VERSIONS_PAGE_SIZE = 100;

export interface GithubFetchResponse {
	readonly ok: boolean;
	readonly status: number;
	text(): Promise<string>;
	json(): Promise<JsonValue>;
}

export type GithubFetch = (
	url: string,
	init: {
		readonly method: string;
		readonly headers: Record<string, string>;
		readonly body?: string;
	},
) => Promise<GithubFetchResponse>;

export type BrokeredTokenProvider = () => Promise<string>;

export class GithubCredentialsMissingError extends Error {
	readonly code = GITHUB_CREDENTIALS_MISSING;
	constructor() {
		super(
			"runner-github: no brokered GitHub installation token available — wire a token provider (the Yard broker) or mint one from HoBo's GitHub App through the owner store session (github-app://<owner>/<repo> after HoBo MCP choose_secret_store and hobo ci app create); the environment is never read.",
		);
		this.name = "GithubCredentialsMissingError";
	}
}

export class GithubApiError extends Error {
	readonly code = GITHUB_API_ERROR;
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "GithubApiError";
		this.status = status;
	}
}

export interface WorkflowDispatchInput {
	readonly workflow: string;
	readonly ref: string;
	readonly inputs?: Record<string, string>;
}

export interface WorkflowRun {
	readonly id: number;
	readonly status: string;
	readonly conclusion: string | null;
	readonly htmlUrl: string;
}

declare const dispatchedWorkflowRunBrand: unique symbol;

export interface DispatchedWorkflowRun {
	readonly [dispatchedWorkflowRunBrand]: "DispatchedWorkflowRun";
	readonly id: number;
	readonly htmlUrl: string;
}

export function parseWorkflowDispatchResponse(
	url: string,
	status: number,
	details: JsonValue | null,
): DispatchedWorkflowRun {
	if (
		status !== 200 ||
		!isJsonObject(details) ||
		!isJsonNumber(details.workflow_run_id) ||
		!Number.isSafeInteger(details.workflow_run_id) ||
		details.workflow_run_id <= 0
	) {
		throw new GithubApiError(
			`runner-github: POST ${url} answered ${status} without a workflow_run_id, so the dispatched run cannot be identified`,
			status,
		);
	}
	const handle = {
		id: details.workflow_run_id,
		htmlUrl: isJsonString(details.html_url) ? details.html_url : "",
	};
	return handle as DispatchedWorkflowRun;
}

export function dispatchedRunImageTag(run: DispatchedWorkflowRun): string {
	return `run-${run.id}`;
}

export interface GithubActionsClientOptions {
	readonly owner: string;
	readonly repo: string;
	readonly token: BrokeredTokenProvider;
	readonly fetch?: GithubFetch;
	readonly baseUrl?: string;
}

export interface GithubActionsClient {
	dispatchWorkflowRun(
		input: WorkflowDispatchInput,
	): Promise<DispatchedWorkflowRun>;
	getRun(run: DispatchedWorkflowRun): Promise<WorkflowRun>;
	containerDigestForRun(
		packageName: string,
		run: DispatchedWorkflowRun,
	): Promise<string>;
	latestContainerDigest(packageName: string): Promise<string>;
}

const globalFetch: GithubFetch = (url, init) => {
	const fetchImpl = globalThis.fetch;
	const tag = Object.prototype.toString.call(fetchImpl);
	if (tag !== "[object Function]" && tag !== "[object AsyncFunction]") {
		throw new Error(
			"runner-github: no global fetch available; inject one via createGithubActionsClient({ fetch })",
		);
	}
	return fetchImpl(url, init);
};

export type GithubCredentialResolver = Readonly<{
	resolve(
		ref: string,
		scope: string,
	): Promise<Readonly<Record<string, string>>>;
}>;

export function githubAppTokenProvider(
	credentials: GithubCredentialResolver,
	repository: Readonly<{ owner: string; repo: string }>,
): BrokeredTokenProvider {
	return async () => {
		const ref = githubAppInstallationRef(
			`${repository.owner}/${repository.repo}`,
		);
		const material = await credentials
			.resolve(ref, "github.actions")
			.catch(() => undefined);
		const token = material?.token;
		if (!token) throw new GithubCredentialsMissingError();
		return token;
	};
}

function versionTags(version: JsonValue): readonly string[] {
	if (!isJsonObject(version) || !isJsonObject(version.metadata)) return [];
	const container = version.metadata.container;
	if (!isJsonObject(container) || !isJsonArray(container.tags)) return [];
	return container.tags.filter(isJsonString);
}

export function createGithubActionsClient(
	options: GithubActionsClientOptions,
): GithubActionsClient {
	const transport = options.fetch ?? globalFetch;
	const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
	const owner = encodeURIComponent(options.owner);
	const repoBase = `${baseUrl}/repos/${owner}/${encodeURIComponent(options.repo)}`;

	async function headers(): Promise<Record<string, string>> {
		const token = await options.token();
		return {
			authorization: `Bearer ${token}`,
			accept: "application/vnd.github+json",
			"x-github-api-version": GITHUB_API_VERSION,
		};
	}

	async function request(
		method: string,
		url: string,
		body?: string,
	): Promise<GithubFetchResponse> {
		const response = await transport(url, {
			method,
			headers: await headers(),
			...(body === undefined ? undefined : { body }),
		});
		if (!response.ok) {
			const detail = await response.text();
			throw new GithubApiError(
				`runner-github: ${method} ${url} failed with ${response.status}: ${detail}`,
				response.status,
			);
		}
		return response;
	}

	function parseRun(raw: JsonValue, expectedId: number): WorkflowRun {
		if (!isJsonObject(raw) || !isJsonNumber(raw.id)) {
			throw new GithubApiError(
				"runner-github: workflow run response missing numeric id",
				200,
			);
		}
		if (raw.id !== expectedId) {
			throw new GithubApiError(
				`runner-github: asked for run ${expectedId} and GitHub answered run ${raw.id}`,
				200,
			);
		}
		return {
			id: raw.id,
			status: isJsonString(raw.status) ? raw.status : "queued",
			conclusion: isJsonString(raw.conclusion) ? raw.conclusion : null,
			htmlUrl: isJsonString(raw.html_url) ? raw.html_url : "",
		};
	}

	return {
		async dispatchWorkflowRun(input) {
			const url = `${repoBase}/actions/workflows/${encodeURIComponent(input.workflow)}/dispatches`;
			const response = await request(
				"POST",
				url,
				JSON.stringify({
					ref: input.ref,
					inputs: input.inputs ?? {},
					return_run_details: true,
				}),
			);
			const details = response.status === 200 ? await response.json() : null;
			return parseWorkflowDispatchResponse(url, response.status, details);
		},

		async getRun(run) {
			const response = await request(
				"GET",
				`${repoBase}/actions/runs/${run.id}`,
			);
			return parseRun(await response.json(), run.id);
		},

		async latestContainerDigest(packageName) {
			const response = await request(
				"GET",
				`${baseUrl}/orgs/${owner}/packages/container/${encodeURIComponent(packageName)}/versions?per_page=1`,
			);
			const versions = await response.json();
			const first = isJsonArray(versions) ? versions[0] : undefined;
			const digest =
				isJsonObject(first) && isJsonString(first.name) ? first.name : "";
			if (!digest.startsWith("sha256:")) {
				throw new GithubApiError(
					`runner-github: package ${packageName} has no sha256 version digest yet`,
					200,
				);
			}
			return digest;
		},

		async containerDigestForRun(packageName, run) {
			const tag = dispatchedRunImageTag(run);
			const versionsUrl = `${baseUrl}/orgs/${owner}/packages/container/${encodeURIComponent(packageName)}/versions`;
			for (let page = 1; ; page += 1) {
				const response = await request(
					"GET",
					`${versionsUrl}?per_page=${PACKAGE_VERSIONS_PAGE_SIZE}&page=${page}`,
				);
				const versions = await response.json();
				const listed = isJsonArray(versions) ? versions : [];
				const tagged = listed.find((version) =>
					versionTags(version).includes(tag),
				);
				if (tagged !== undefined) {
					const digest =
						isJsonObject(tagged) && isJsonString(tagged.name)
							? tagged.name
							: "";
					if (!digest.startsWith("sha256:")) {
						throw new GithubApiError(
							`runner-github: package ${packageName} version tagged ${tag} has no sha256 digest`,
							200,
						);
					}
					return digest;
				}
				if (listed.length < PACKAGE_VERSIONS_PAGE_SIZE) {
					throw new GithubApiError(
						`runner-github: package ${packageName} has no version tagged ${tag}, so run ${run.id} published no image`,
						404,
					);
				}
			}
		},
	};
}
