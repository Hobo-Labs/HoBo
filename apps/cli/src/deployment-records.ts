import { type PromotionRecord, PromotionState } from "@hobo/cd-core";
import type {
	deploymentViewProjection,
	topologyViewProjection,
} from "@hobo/control-plane";
import type { LocalDeploymentReceipt } from "./_generated/composition_pb.js";
import { recoverySteps } from "./local-container-isolation.js";
import { LocalDeploymentAccessDenied } from "./project-ownership.js";

export const INCIDENT_STATES = Object.freeze([
	PromotionState.FAILED,
	PromotionState.ROLLED_BACK,
	PromotionState.REJECTED,
]);

export type YardDeploymentView = NonNullable<
	ReturnType<typeof deploymentViewProjection.get>
>;
export type YardTopologyView = NonNullable<
	ReturnType<typeof topologyViewProjection.get>
>;

export interface YardDeploymentRecord {
	readonly mode: "yard";
	readonly key: string;
	readonly deploymentId: string;
	readonly recordedAt: string;
	readonly view: YardDeploymentView;
	readonly topology: YardTopologyView | undefined;
}

export type LocalDeploymentCondition =
	| {
			readonly state:
				| "running"
				| "unhealthy"
				| "unsupervised"
				| "stopped"
				| "unknown";
	  }
	| {
			readonly state: "quarantined";
			readonly reason: string;
			readonly commands: readonly string[];
	  };

export interface LocalDeploymentRecord {
	readonly mode: "local";
	readonly key: string;
	readonly receipt: LocalDeploymentReceipt;
	readonly condition: LocalDeploymentCondition;
}

export interface PromotionDeploymentRecord {
	readonly mode: "promotion";
	readonly key: string;
	readonly promotion: PromotionRecord;
}

export type DeploymentRecord =
	| YardDeploymentRecord
	| LocalDeploymentRecord
	| PromotionDeploymentRecord;

export type DeploymentMode = DeploymentRecord["mode"];

export interface UnreadableDeploymentSource {
	readonly mode: DeploymentMode;
	readonly reason: string;
}

export interface DeploymentRecordSet {
	readonly records: readonly DeploymentRecord[];
	readonly unreadable: readonly UnreadableDeploymentSource[];
}

export interface YardHistory {
	readonly recordedAt: string;
	readonly view: YardDeploymentView;
	readonly topology: YardTopologyView | undefined;
}

export interface DeploymentRecordSources {
	readonly yard: (
		deploymentId: string,
		projectDir: string,
	) => Promise<YardHistory | undefined>;
	readonly local: (
		projectDir: string,
	) => Promise<LocalDeploymentReceipt | undefined>;
	readonly condition: (
		receipt: LocalDeploymentReceipt,
	) => Promise<LocalDeploymentCondition>;
	readonly promotions: (
		projectDir: string,
		signal: AbortSignal,
	) => Promise<readonly PromotionRecord[]>;
}

export interface DeploymentRecords {
	readonly read: (
		projectDir: string,
		deploymentId: string,
		signal?: AbortSignal,
		scope?: "local",
	) => Promise<DeploymentRecordSet>;
}

export function unhandledDeploymentMode(record: never): never {
	throw new Error(`Unhandled deployment record ${JSON.stringify(record)}`);
}

export function isLiveDeployment(record: DeploymentRecord): boolean {
	switch (record.mode) {
		case "yard":
			return (
				record.view.status === "deployed" &&
				Object.values(record.view.resources).some(
					(lifecycle) => lifecycle !== "destroyed",
				)
			);
		case "local":
			return record.condition.state !== "stopped";
		case "promotion":
			return record.promotion.state === PromotionState.PROMOTED;
		default:
			return unhandledDeploymentMode(record);
	}
}

export interface LocalStanding {
	readonly status: string;
	readonly line: string;
	readonly attention?: {
		readonly code: string;
		readonly remediation: readonly string[];
	};
}

export function localStanding({
	receipt: { primaryUrl, startedAt },
	condition,
}: LocalDeploymentRecord): LocalStanding {
	switch (condition.state) {
		case "running":
			return {
				status: "deployed",
				line: `running locally at ${primaryUrl} since ${startedAt}`,
			};
		case "stopped":
			return {
				status: "stopped",
				line: `stopped locally (was at ${primaryUrl})`,
			};
		case "quarantined":
			return {
				status: "quarantined",
				line: `quarantined locally at ${primaryUrl}, where its containers may still run. ${condition.reason}. Stored data was kept`,
				attention: {
					code: "HOBO_LOCAL_CONTAINERS_QUARANTINED",
					remediation: recoverySteps(condition.commands),
				},
			};
		case "unsupervised":
			return {
				status: "unsupervised",
				line: `unsupervised. Local containers are still running, but the HoBo worker has stopped and cannot confirm that ${primaryUrl} is serving requests`,
				attention: {
					code: "HOBO_LOCAL_DEPLOYMENT_UNSUPERVISED",
					remediation: [
						"Run `hobo up` to check it and manage it again, or `hobo down` to stop it. Stored data is kept.",
					],
				},
			};
		case "unhealthy":
			return {
				status: "unhealthy",
				line: `not serving locally at ${primaryUrl}. Its services are paused, stopped or unhealthy`,
				attention: {
					code: "HOBO_LOCAL_DEPLOYMENT_UNHEALTHY",
					remediation: [
						"If you paused it, resume it. Otherwise run `hobo down`, then `hobo up`. Stored data is kept.",
					],
				},
			};
		case "unknown":
			return {
				status: "unknown",
				line: `recorded locally at ${primaryUrl}, but HoBo could not check whether it runs`,
				attention: {
					code: "HOBO_STATUS_UNREADABLE",
					remediation: [
						"Check that Docker Engine is running and that this account can use it, then run `hobo status` again.",
					],
				},
			};
	}
}

export function liveDeploymentKeys(
	records: readonly DeploymentRecord[],
): readonly string[] {
	return records
		.filter(isLiveDeployment)
		.map((record) => record.key)
		.sort();
}

function reasonOf(result: PromiseRejectedResult): string {
	return result.reason instanceof Error
		? result.reason.message
		: String(result.reason);
}

export function createDeploymentRecords(
	sources: DeploymentRecordSources,
): DeploymentRecords {
	return Object.freeze({
		async read(
			projectDir: string,
			deploymentId: string,
			signal: AbortSignal = new AbortController().signal,
			scope?: "local",
		): Promise<DeploymentRecordSet> {
			const [yard, local, promotions] = await Promise.allSettled([
				scope === "local" ? undefined : sources.yard(deploymentId, projectDir),
				sources.local(projectDir),
				scope === "local" ? [] : sources.promotions(projectDir, signal),
			]);
			signal.throwIfAborted();
			const records: DeploymentRecord[] = [];
			const unreadable: UnreadableDeploymentSource[] = [];
			if (yard.status === "rejected")
				unreadable.push({ mode: "yard", reason: reasonOf(yard) });
			else if (yard.value)
				records.push({
					mode: "yard",
					key: `yard:${deploymentId}`,
					deploymentId,
					...yard.value,
				});
			if (
				local.status === "rejected" &&
				local.reason instanceof LocalDeploymentAccessDenied
			)
				throw local.reason;
			if (local.status === "rejected")
				unreadable.push({ mode: "local", reason: reasonOf(local) });
			else if (local.value)
				records.push({
					mode: "local",
					key: `local:${local.value.leaseId}`,
					receipt: local.value,
					condition: await sources.condition(local.value),
				});
			if (promotions.status === "rejected")
				unreadable.push({
					mode: "promotion",
					reason: reasonOf(promotions),
				});
			else
				records.push(
					...[...promotions.value]
						.sort((a, b) => a.promotionId.localeCompare(b.promotionId))
						.map(
							(promotion): PromotionDeploymentRecord => ({
								mode: "promotion",
								key: `promotion:${promotion.promotionId}`,
								promotion,
							}),
						),
				);
			return Object.freeze({
				records: Object.freeze(records),
				unreadable: Object.freeze(unreadable),
			});
		},
	});
}
