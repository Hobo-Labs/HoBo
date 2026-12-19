// Credential-gated Convex Management API client. Honesty rules
// (docs/design/live-provider-matrix.md): the live path activates only when a
// broker-supplied deploy key is present, requests are formed against an
// injected fetch so tests never need the network, and a missing credential
// FAILS CLOSED with a remediation naming the broker path — never a silent
// no-op. Env inspection is presence-only; values are never logged or echoed.

import type { JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";

export const CONVEX_MANAGEMENT_API_BASE = "https://api.convex.dev/v1";

export interface ConvexManagementClientOptions {
	/** Broker-minted deploy key; absence gates the client closed. */
	readonly deployKey?: string;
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

export class ConvexCredentialsError extends Error {
	constructor() {
		super(
			"convex deploy is credential-gated: need broker CONVEX_DEPLOY_KEY " +
				"(Convex Cloud) or CONVEX_SELF_HOSTED_URL + CONVEX_SELF_HOSTED_ADMIN_KEY " +
				"(self-host). Route via secretRef / Yard token broker — never Bindle config.",
		);
		this.name = "ConvexCredentialsError";
	}
}

export interface ConvexManagementClient {
	/** True when a credential is present (presence-only; value never exposed). */
	readonly live: boolean;
	listDeployments(): Promise<readonly ConvexDeploymentInfo[]>;
	createDeployment(
		request: ConvexDeploymentRequest,
	): Promise<ConvexDeploymentInfo>;
}

export function createConvexManagementClient(
	options: ConvexManagementClientOptions = {},
): ConvexManagementClient {
	const deployKey = options.deployKey?.trim();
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
		if (!deployKey) {
			throw new ConvexCredentialsError();
		}
		const response = await fetchImpl(`${base}${path}`, {
			...init,
			redirect: "error",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${deployKey}`,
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
		live: Boolean(deployKey),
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

/**
 * Presence-only preflight (deploy-preflight pattern): report whether the
 * Convex lane could go live and what is missing — inspects env-var PRESENCE,
 * never values.
 */
export function describeConvexTarget(env: Record<string, string | undefined>): {
	live: boolean;
	missing: readonly string[];
} {
	const missing = ["CONVEX_DEPLOY_KEY"].filter((name) => !env[name]?.trim());
	return Object.freeze({ live: missing.length === 0, missing });
}
