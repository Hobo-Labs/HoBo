import { createHash } from "node:crypto";
import type { EventEnvelope, EventStore } from "@hobo/core";
import { isJsonString } from "@hobo/core/json";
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
	release(
		reference: DeploymentQuotaClaimReference,
	): Promise<{ readonly kind: "released" | "existing" }>;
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

export class DeploymentHistoryMovedError extends Error {
	readonly code = "gateway.history-moved";
	constructor(deploymentId: string) {
		super(`deployment ${deploymentId} changed while its quota was claimed`);
		this.name = "DeploymentHistoryMovedError";
	}
}

export interface DeploymentOccupancy {
	readonly vacated: readonly number[];
	readonly planned: boolean;
	readonly closed: boolean;
}

export const VACANT: DeploymentOccupancy = {
	vacated: [0],
	planned: false,
	closed: false,
};

export function occupy(
	state: DeploymentOccupancy,
	{ type, seq }: Pick<EventEnvelope, "type" | "seq">,
): DeploymentOccupancy {
	switch (type) {
		case CLOUD_EVENTS.DeploymentPlanned:
		case CLOUD_EVENTS.DeploymentImported:
			return { ...state, planned: true };
		case CLOUD_EVENTS.DeploymentReopened:
			return { ...state, planned: true, closed: false };
		case CLOUD_EVENTS.DeploymentRolledBack:
			return {
				vacated: [...state.vacated, seq],
				planned: false,
				closed: true,
			};
		case CLOUD_EVENTS.DeploymentPlanRejected:
			return state.planned || state.closed
				? state
				: { ...state, vacated: [...state.vacated, seq] };
		default:
			return state;
	}
}

export function vacatedAt(state: DeploymentOccupancy): number {
	return state.vacated.at(-1) ?? 0;
}

export function deploymentOccupancy(
	history: readonly EventEnvelope[],
): DeploymentOccupancy {
	return history.reduce(occupy, VACANT);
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
	for (const seq of vacated.slice(0, -1).reverse()) {
		const reference = {
			tenantId: scope.tenant,
			claimKey: claimKey(scope.deploymentId, seq),
		};
		try {
			if ((await quota.release(reference)).kind === "existing") return;
		} catch (error) {
			if (!(error instanceof Error) || codeOf(error) !== "claim-unknown")
				throw error;
		}
	}
}

export async function claimDeploymentQuota(
	quota: DeploymentQuotaAuthority,
	scope: DeploymentQuotaScope,
	history: readonly EventEnvelope[],
): Promise<void> {
	const { vacated } = deploymentOccupancy(history);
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
			if (reason === "claim-released")
				throw new DeploymentHistoryMovedError(scope.deploymentId);
			if (reason !== undefined && DENIALS.has(reason))
				throw new DeploymentQuotaDeniedError(reason, error);
			throw error;
		});
}

interface DeploymentQuotaDeps {
	readonly store: EventStore;
	readonly tenantQuota: DeploymentQuotaAuthority;
}

export async function claimOpenDeploymentQuota(
	deps: DeploymentQuotaDeps,
	scope: DeploymentQuotaScope,
	history: readonly EventEnvelope[],
): Promise<number> {
	const before = deploymentOccupancy(history);
	const claimedAt = vacatedAt(before);
	if (before.closed) {
		await releaseVacated(deps.tenantQuota, scope, before.vacated);
		return claimedAt;
	}
	await claimDeploymentQuota(deps.tenantQuota, scope, history);
	const after = deploymentOccupancy(
		await readDeploymentHistory(deps.store, scope.deploymentId, scope.tenant),
	);
	if (vacatedAt(after) === claimedAt) return claimedAt;
	await releaseStaleClaim(deps.tenantQuota, scope, claimedAt);
	throw new DeploymentHistoryMovedError(scope.deploymentId);
}

export async function releaseStaleClaim(
	quota: DeploymentQuotaAuthority,
	scope: DeploymentQuotaScope,
	claimedAt: number,
): Promise<void> {
	await quota
		.release({
			tenantId: scope.tenant,
			claimKey: claimKey(scope.deploymentId, claimedAt),
		})
		.catch((error: Error) => {
			if (codeOf(error) !== "claim-unknown") throw error;
		});
}

export async function releaseDeploymentQuota(
	deps: DeploymentQuotaDeps,
	scope: DeploymentQuotaScope,
): Promise<void> {
	const history = await readDeploymentHistory(
		deps.store,
		scope.deploymentId,
		scope.tenant,
	);
	await releaseVacated(
		deps.tenantQuota,
		scope,
		deploymentOccupancy(history).vacated,
	);
}
