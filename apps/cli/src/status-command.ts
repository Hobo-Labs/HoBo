import type { CommandModule } from "@hobo/commands";
import { deploymentIdFor } from "@hobo/commands";
import {
	createDeploymentRecords,
	type DeploymentRecordSources,
	isLiveDeployment,
	type LocalDeploymentRecord,
	liveDeploymentKeys,
	localStanding,
	type YardDeploymentRecord,
} from "./deployment-records.js";

export interface StatusCommandDeps {
	readonly sources?: Omit<DeploymentRecordSources, "promotions">;
}

type AppRecord = YardDeploymentRecord | LocalDeploymentRecord;

function describe(record: AppRecord) {
	const live = isLiveDeployment(record);
	if (record.mode === "local") {
		const { receipt } = record;
		const { status, line, attention } = localStanding(record);
		return {
			line,
			attention,
			data: {
				key: record.key,
				mode: record.mode,
				live,
				status,
				primaryUrl: receipt.primaryUrl,
				campId: receipt.campId,
				providerId: receipt.providerId,
				startedAt: receipt.startedAt,
			},
		};
	}
	const { view } = record;
	const resources = Object.entries(view.resources).sort(([a], [b]) =>
		a.localeCompare(b),
	);
	const status =
		!live && view.status === "deployed" ? "not_deployed" : view.status;
	return {
		line: [
			`${status.replaceAll("_", " ")} through its Yard, last changed ${record.recordedAt}`,
			...resources.map(([name, lifecycle]) => `  ${name}: ${lifecycle}`),
		].join("\n"),
		attention: undefined,
		data: {
			key: record.key,
			mode: record.mode,
			live,
			status,
			recordedAt: record.recordedAt,
			resources: view.resources,
			...(view.rejection !== undefined
				? { rejection: view.rejection }
				: undefined),
		},
	};
}

export function createStatusCommand(
	deps: StatusCommandDeps = {},
): CommandModule<"status"> {
	return {
		run: async ({ context, flags }) => {
			if (!deps.sources)
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo status has no deployment records wired — run it from the composed `hobo` binary.",
					data: { command: "status" },
				};
			const projectDir = context.projectDir ?? flags.cwd;
			const deploymentId = deploymentIdFor(projectDir);
			const { records, unreadable } = await createDeploymentRecords({
				...deps.sources,
				promotions: async () => [],
			}).read(projectDir, deploymentId);
			const deployments = records
				.filter((record): record is AppRecord => record.mode !== "promotion")
				.map(describe);
			const live = deployments.find(({ data }) => data.live);
			const current = live ?? deployments[0];
			const data = {
				command: "status",
				deploymentId,
				live: liveDeploymentKeys(records),
				deployments: deployments.map((deployment) => deployment.data),
				unreadable: unreadable.map(({ mode, reason }) => ({ mode, reason })),
			};
			if (!live && unreadable.length > 0)
				return {
					ok: false,
					status: "unknown",
					code: "HOBO_STATUS_UNREADABLE",
					message: `hobo status: could not read every deployment record of ${deploymentId}: ${unreadable.map(({ mode, reason }) => `${mode}: ${reason}`).join("; ")}`,
					remediation: [
						"Run `hobo doctor` to check the HoBo home, then rerun `hobo status`.",
					],
					data,
				};
			if (!current)
				return {
					ok: true,
					status: "not_deployed",
					code: "HOBO_OK",
					message: `${deploymentId} is not deployed. Run \`hobo up\` to deploy it. Builds delivered by HoBo CD are in \`hobo cd status\`.`,
					data,
				};
			const message = deployments
				.map(({ line }) => `${deploymentId}: ${line}`)
				.join("\n");
			const troubled = deployments.find(({ attention }) => attention);
			if (troubled?.attention)
				return {
					ok: false,
					status: troubled.data.status,
					code: troubled.attention.code,
					message,
					remediation: [...troubled.attention.remediation],
					data,
				};
			return {
				ok: true,
				status: current.data.status,
				code: "HOBO_OK",
				message,
				data,
			};
		},
	};
}
