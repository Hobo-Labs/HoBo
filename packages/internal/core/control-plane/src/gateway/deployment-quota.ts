import { createHash } from "node:crypto";
import type { EventEnvelope, EventStore } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import { CLOUD_EVENTS } from "../events.js";
import { readDeploymentHistory } from "../orchestrator/history-scope.js";

export interface DeploymentQuotaClaimReference {
	readonly tenantId: string;
	readonly claimKey: string;
}

export interface DeploymentQuotaClaim extends DeploymentQuotaClaimReference {
	readonly kind: "deployments";
	readonly units: number;
}

export interface DeploymentQuotaAuthority {
	claim(request: DeploymentQuotaClaim): Promise<object>;
	release(reference: DeploymentQuotaClaimReference): Promise<object>;
}

export interface DeploymentQuotaScope {
	readonly tenant: string;
	readonly deploymentId: string;
}

const DENIALS: ReadonlySet<string> = new Set([
	"limit-reached",
	"no-limit",
	"tenant-closed",
]);

export class DeploymentQuotaDeniedError extends Error {
	readonly code = "gateway.quota-denied";
	constructor(
		readonly reason: string,
		cause: Error,
	) {
		super(`the tenant's deployment quota refused this: ${cause.message}`, {
			cause,
		});
		this.name = "DeploymentQuotaDeniedError";
	}
}

function codeOf(error: Error): string | undefined {
	return "code" in error && isJsonString(error.code) ? error.code : undefined;
}

function vacancies(history: readonly EventEnvelope[]): readonly number[] {
	const live = new Set<string>();
	const vacated = [0];
	let planned = false;
	for (const { type, data, seq } of history) {
		const resource =
			isJsonObject(data) && isJsonString(data.resourceId)
				? data.resourceId
				: "";
		switch (type) {
			case CLOUD_EVENTS.DeploymentPlanned:
			case CLOUD_EVENTS.DeploymentImported:
				planned = true;
				break;
			case CLOUD_EVENTS.ResourceProvisioning:
			case CLOUD_EVENTS.ResourceProvisioned:
				live.add(resource);
				break;
			case CLOUD_EVENTS.ResourceDestroyed:
				live.delete(resource);
				if (live.size > 0) break;
				planned = false;
				vacated.push(seq);
				break;
			case CLOUD_EVENTS.DeploymentPlanRejected:
				if (!planned && live.size === 0) vacated.push(seq);
				break;
		}
	}
	return vacated;
}

function claimKey(deploymentId: string, vacated: number): string {
	const digest = createHash("sha256").update(deploymentId).digest("hex");
	return `deployment:${digest}:${vacated}`;
}

async function releaseVacated(
	quota: DeploymentQuotaAuthority,
	scope: DeploymentQuotaScope,
	vacated: readonly number[],
): Promise<void> {
	for (const seq of vacated.slice(0, -1))
		await quota
			.release({
				tenantId: scope.tenant,
				claimKey: claimKey(scope.deploymentId, seq),
			})
			.catch((error: Error) => {
				if (codeOf(error) !== "claim-unknown") throw error;
			});
}

export async function claimDeploymentQuota(
	quota: DeploymentQuotaAuthority,
	scope: DeploymentQuotaScope,
	history: readonly EventEnvelope[],
): Promise<void> {
	const vacated = vacancies(history);
	await releaseVacated(quota, scope, vacated);
	await quota
		.claim({
			tenantId: scope.tenant,
			claimKey: claimKey(scope.deploymentId, vacated.at(-1) ?? 0),
			kind: "deployments",
			units: 1,
		})
		.catch((error: Error) => {
			const reason = codeOf(error);
			if (reason !== undefined && DENIALS.has(reason))
				throw new DeploymentQuotaDeniedError(reason, error);
			throw error;
		});
}

export async function releaseDeploymentQuota(
	deps: {
		readonly store: EventStore;
		readonly tenantQuota: DeploymentQuotaAuthority;
	},
	scope: DeploymentQuotaScope,
): Promise<void> {
	const history = await readDeploymentHistory(
		deps.store,
		scope.deploymentId,
		scope.tenant,
	);
	await releaseVacated(deps.tenantQuota, scope, vacancies(history));
}
