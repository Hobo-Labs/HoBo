import type { JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";

export const CONVEX_MANAGEMENT_API_BASE = "https://api.convex.dev/v1";

export interface ConvexManagementClientOptions {
	readonly teamAccessToken?: string;
	readonly projectId?: string;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
}

export type ConvexDeploymentType = "dev" | "prod" | "preview" | "custom";

const DEPLOYMENT_TYPES: readonly string[] = [
	"dev",
	"prod",
	"preview",
	"custom",
];

function isDeploymentType(
	value: JsonValue | undefined,
): value is ConvexDeploymentType {
	return isJsonString(value) && DEPLOYMENT_TYPES.includes(value);
}

export interface ConvexDeploymentInfo {
	readonly name: string;
	readonly url: string;
	readonly deploymentType: ConvexDeploymentType;
}

export interface ConvexDeploymentRequest {
	readonly type: ConvexDeploymentType;
	readonly reference?: string;
}

export const CONVEX_TEAM_ACCESS_TOKEN_ENTRY = "CONVEX_TEAM_ACCESS_TOKEN";

export class ConvexManagementCredentialsError extends Error {
	constructor() {
		super(
			"convex management API is credential-gated: need a Convex team access token " +
				"or OAuth application token, sent as Authorization: Bearer, from the owner " +
				`store entry owner://${CONVEX_TEAM_ACCESS_TOKEN_ENTRY}. A deploy key cannot ` +
				"call the Management API. Route via secretRef / Yard token broker — never Bindle config.",
		);
		this.name = "ConvexManagementCredentialsError";
	}
}

export interface ConvexManagementClient {
	readonly live: boolean;
	listDeployments(): Promise<readonly ConvexDeploymentInfo[]>;
	createDeployment(
		request: ConvexDeploymentRequest,
	): Promise<ConvexDeploymentInfo>;
}

export function createConvexManagementClient(
	options: ConvexManagementClientOptions = {},
): ConvexManagementClient {
	const teamAccessToken = options.teamAccessToken?.trim();
	const base = (options.apiBase ?? CONVEX_MANAGEMENT_API_BASE).replace(
		/\/+$/u,
		"",
	);
	const target = new URL(base);
	if (
		target.protocol !== "https:" ||
		target.username ||
		target.password ||
		target.search ||
		target.hash
	) {
		throw new Error(
			"convex management API base must be an HTTPS URL without credentials, query, or fragment",
		);
	}
	const projectId = options.projectId?.trim();
	if (projectId !== undefined && !/^[1-9][0-9]{0,18}$/u.test(projectId)) {
		throw new Error("convex management project id must be a positive integer");
	}
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;

	function projectPath(operation: string): string {
		if (!projectId) {
			throw new Error(
				"convex management API calls are project-scoped: pass the bound projectId",
			);
		}
		return `/projects/${projectId}/${operation}`;
	}

	async function request(path: string, init?: RequestInit): Promise<JsonValue> {
		if (!teamAccessToken) {
			throw new ConvexManagementCredentialsError();
		}
		const response = await fetchImpl(`${base}${path}`, {
			...init,
			redirect: "error",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${teamAccessToken}`,
				...(init?.body === undefined
					? undefined
					: { "content-type": "application/json" }),
			},
		});
		if (!response.ok) {
			throw new Error(
				`convex management API ${path} failed with ${response.status}`,
			);
		}
		// SAFETY: fetch json() is a JSON value at this management-API boundary.
		return (await response.json()) as JsonValue;
	}

	function parseDeployment(value: JsonValue): ConvexDeploymentInfo {
		if (!isJsonObject(value)) {
			throw new Error("convex deployment payload must be an object");
		}
		const name = value.name;
		const url = value.deploymentUrl;
		const deploymentType = value.deploymentType;
		if (!isJsonString(name) || name.length === 0) {
			throw new Error("convex deployment payload missing name");
		}
		if (!isJsonString(url) || url.length === 0) {
			throw new Error("convex deployment payload missing deploymentUrl");
		}
		if (!isDeploymentType(deploymentType)) {
			throw new Error("convex deployment payload missing deploymentType");
		}
		return Object.freeze({ name, url, deploymentType });
	}

	return {
		live: Boolean(teamAccessToken),
		async listDeployments() {
			const payload = await request(projectPath("list_deployments"));
			if (!isJsonArray(payload)) {
				throw new Error("convex deployments payload must be an array");
			}
			return Object.freeze(payload.map(parseDeployment));
		},
		async createDeployment({ type, reference }: ConvexDeploymentRequest) {
			if (!DEPLOYMENT_TYPES.includes(type)) {
				throw new Error(
					"convex deployment type must be dev, prod, preview or custom",
				);
			}
			const trimmed = reference?.trim();
			if (reference !== undefined && !trimmed) {
				throw new Error("convex deployment reference must be non-empty");
			}
			const payload = await request(projectPath("create_deployment"), {
				method: "POST",
				body: JSON.stringify(trimmed ? { type, reference: trimmed } : { type }),
			});
			return parseDeployment(payload);
		},
	};
}

export function describeConvexTarget(
	presentEntries: Record<string, string | undefined>,
): {
	live: boolean;
	missing: readonly string[];
} {
	const missing = [CONVEX_TEAM_ACCESS_TOKEN_ENTRY].filter(
		(name) => !presentEntries[name]?.trim(),
	);
	return Object.freeze({ live: missing.length === 0, missing });
}
