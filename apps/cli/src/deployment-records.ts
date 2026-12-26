import { type PromotionRecord, PromotionState } from "@hobo/cd-core";
import type {
	deploymentViewProjection,
	topologyViewProjection,
} from "@hobo/control-plane";
import type { LocalDeploymentReceipt } from "./_generated/composition_pb.js";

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

export interface LocalDeploymentRecord {
	readonly mode: "local";
	readonly key: string;
	readonly receipt: LocalDeploymentReceipt;
	readonly alive: boolean;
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
	readonly alive: (pid: number) => boolean;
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
			return record.alive;
		case "promotion":
			return record.promotion.state === PromotionState.PROMOTED;
		default:
			return unhandledDeploymentMode(record);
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
			if (local.status === "rejected")
				unreadable.push({ mode: "local", reason: reasonOf(local) });
			else if (local.value)
				records.push({
					mode: "local",
					key: `local:${local.value.leaseId}`,
					receipt: local.value,
					alive: sources.alive(local.value.pid),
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
