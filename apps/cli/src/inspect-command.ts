import type { CommandModule, CommandResult } from "@hobo/commands";
import { deploymentIdFor } from "@hobo/commands";
import {
	getNamedEndpointSession,
	listNamedEndpointSessions,
} from "@hobo/fleet-connectivity";
import {
	type DeploymentRecord,
	type DeploymentRecordSet,
	type DeploymentRecords,
	isLiveDeployment,
	liveDeploymentKeys,
	unhandledDeploymentMode,
	type YardDeploymentRecord,
} from "./deployment-records.js";

type ResultData = NonNullable<CommandResult["data"]>;

export interface InspectCommandDeps {
	readonly records?: DeploymentRecords;
}

function namedEndpoints() {
	const sessions = listNamedEndpointSessions();
	const active =
		getNamedEndpointSession("default") ??
		(sessions[0] ? getNamedEndpointSession(sessions[0].sessionId) : null);
	return {
		sessions,
		namedEndpoints: active?.namedEndpoints ?? [],
		primaryNamedUrl: active?.primaryNamedUrl ?? null,
	};
}

function recordSummary(record: DeploymentRecord): ResultData {
	switch (record.mode) {
		case "yard":
			return {
				key: record.key,
				mode: record.mode,
				live: isLiveDeployment(record),
				deploymentStatus: record.view.status,
			};
		case "local":
			return {
				key: record.key,
				mode: record.mode,
				live: isLiveDeployment(record),
				bindleName: record.receipt.bindleName,
				primaryUrl: record.receipt.primaryUrl,
			};
		case "promotion":
			return {
				key: record.key,
				mode: record.mode,
				live: isLiveDeployment(record),
				buildId: record.promotion.buildId,
				targetCampIds: record.promotion.targetCampIds,
			};
		default:
			return unhandledDeploymentMode(record);
	}
}

function recordsPayload({ records, unreadable }: DeploymentRecordSet) {
	return {
		live: liveDeploymentKeys(records),
		deployments: records.map(recordSummary),
		unreadable: unreadable.map(({ mode, reason }) => ({ mode, reason })),
	};
}

function graphResult(
	record: DeploymentRecord,
	deploymentId: string,
	set: DeploymentRecordSet,
	emitProgress: (line: string) => void,
): CommandResult {
	const base = {
		command: "inspect",
		mode: "graph",
		deploymentId,
		...recordsPayload(set),
	};
	switch (record.mode) {
		case "yard": {
			const graph = record.topology;
			if (!graph)
				return {
					ok: true,
					status: "no_history",
					code: "HOBO_OK",
					message: `hobo inspect graph: deployment "${deploymentId}" has no recorded topology graph.`,
					data: { ...base, found: false },
				};
			for (const node of graph.nodes) {
				const detail = [
					node.port !== undefined ? `port=${node.port}` : undefined,
					node.lifecycle !== undefined
						? `lifecycle=${node.lifecycle}`
						: undefined,
					node.region !== undefined ? `region=${node.region}` : undefined,
				]
					.filter((part) => part !== undefined)
					.join(" ");
				emitProgress(
					`${node.id} (${node.kind})${detail.length > 0 ? ` ${detail}` : ""}`,
				);
				for (const edge of graph.edges) {
					if (edge.from !== node.id) continue;
					emitProgress(`  -[${edge.kind}]-> ${edge.to}`);
				}
			}
			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: `hobo inspect graph: deployment "${deploymentId}" — ${graph.nodes.length} node(s), ${graph.edges.length} edge(s)`,
				data: {
					...base,
					found: true,
					graph: { nodes: graph.nodes, edges: graph.edges },
					...(graph.bindleHash !== undefined
						? { bindleHash: graph.bindleHash }
						: undefined),
				},
			};
		}
		case "local":
			return {
				ok: true,
				status: "local",
				code: "HOBO_OK",
				message: `hobo inspect graph: ${record.receipt.bindleName} runs locally at ${record.receipt.primaryUrl}; the topology graph is recorded for Yard deployments.`,
				data: {
					...base,
					found: false,
					local: true,
					primaryUrl: record.receipt.primaryUrl,
				},
			};
		case "promotion":
			return {
				ok: true,
				status: "promotion",
				code: "HOBO_OK",
				message: `hobo inspect graph: HoBo CD promotion ${record.promotion.promotionId} holds this deployment; the topology graph is recorded for Yard deployments.`,
				data: {
					...base,
					found: false,
					promotionId: record.promotion.promotionId,
				},
			};
		default:
			return unhandledDeploymentMode(record);
	}
}

function yardResult(
	record: YardDeploymentRecord,
	base: ResultData,
	emitProgress: (line: string) => void,
): CommandResult {
	const row = record.view;
	for (const [resource, lifecycle] of Object.entries(row.resources).sort(
		([a], [b]) => a.localeCompare(b),
	))
		emitProgress(`${resource}: ${lifecycle}`);
	return {
		ok: true,
		status: row.status,
		code: "HOBO_OK",
		message: `hobo inspect: deployment "${record.deploymentId}" is ${row.status} (${Object.keys(row.resources).length} resource(s))`,
		data: {
			...base,
			found: true,
			deploymentStatus: row.status,
			resources: row.resources,
			decisions: row.decisions,
			...(row.planHash !== undefined ? { planHash: row.planHash } : undefined),
			...(row.bindleHash !== undefined
				? { bindleHash: row.bindleHash }
				: undefined),
			...(row.rejection !== undefined
				? { rejection: row.rejection }
				: undefined),
			...(row.rollback !== undefined ? { rollback: row.rollback } : undefined),
		},
	};
}

function deploymentResult(
	record: DeploymentRecord,
	base: ResultData,
	emitProgress: (line: string) => void,
): CommandResult {
	switch (record.mode) {
		case "yard":
			return yardResult(record, base, emitProgress);
		case "local": {
			const { receipt } = record;
			emitProgress(`${receipt.bindleName}: running at ${receipt.primaryUrl}`);
			const status = record.alive ? "deployed" : "stopped";
			return {
				ok: true,
				status,
				code: "HOBO_OK",
				message: record.alive
					? `hobo inspect: ${receipt.bindleName} is running locally at ${receipt.primaryUrl}`
					: `hobo inspect: ${receipt.bindleName}'s local deployment process ${receipt.pid} has stopped`,
				data: {
					...base,
					found: true,
					mode: "local",
					deploymentStatus: status,
					bindleName: receipt.bindleName,
					primaryUrl: receipt.primaryUrl,
					providerId: receipt.providerId,
					campId: receipt.campId,
					brokerId: receipt.brokerId,
					componentHost: receipt.componentHost,
					startedAt: receipt.startedAt,
				},
			};
		}
		case "promotion": {
			const { promotion } = record;
			const live = isLiveDeployment(record);
			emitProgress(
				`${promotion.promotionId}: ${promotion.buildId} to ${promotion.targetCampIds.join(", ")}`,
			);
			return {
				ok: true,
				status: live ? "deployed" : "promotion",
				code: "HOBO_OK",
				message: `hobo inspect: HoBo CD promotion ${promotion.promotionId} of ${promotion.buildId} is ${live ? "promoted" : "not promoted"}`,
				data: {
					...base,
					found: true,
					mode: "promotion",
					deploymentStatus: live ? "deployed" : "promotion",
					promotionId: promotion.promotionId,
					buildId: promotion.buildId,
					targetCampIds: promotion.targetCampIds,
					requestedAt: promotion.requestedAt,
				},
			};
		}
		default:
			return unhandledDeploymentMode(record);
	}
}

function primaryRecord(
	records: readonly DeploymentRecord[],
): DeploymentRecord | undefined {
	return records.find(isLiveDeployment) ?? records[0];
}

export function createInspectCommand(
	deps: InspectCommandDeps = {},
): CommandModule<"inspect"> {
	return {
		run: async (input) => {
			const { context, flags, args, emitProgress } = input;
			if (args[0] === "source") {
				const { inspectDeliverySource } = await import(
					"./source-inspection.js"
				);
				return inspectDeliverySource(input);
			}
			const { records } = deps;
			if (!records) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo inspect has no deployment records wired — run it from the composed `hobo` binary.",
					data: { command: "inspect" },
				};
			}

			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const deploymentId = deploymentIdFor(projectDir);
			const set = await records.read(projectDir, deploymentId);

			if (args[0] === "graph") {
				const record =
					set.records.find(
						(candidate) =>
							candidate.mode === "yard" && candidate.topology !== undefined,
					) ?? primaryRecord(set.records);
				if (record) return graphResult(record, deploymentId, set, emitProgress);
				return {
					ok: true,
					status: "no_history",
					code: "HOBO_OK",
					message: `hobo inspect graph: no deployment history for "${deploymentId}" — run \`hobo up\` first.`,
					data: {
						command: "inspect",
						mode: "graph",
						deploymentId,
						found: false,
						...recordsPayload(set),
					},
				};
			}

			const record = primaryRecord(set.records);
			const named = record
				? namedEndpoints()
				: { sessions: [], namedEndpoints: [], primaryNamedUrl: null };
			const base = {
				command: "inspect",
				deploymentId,
				...recordsPayload(set),
				...named,
			};
			if (!record)
				return {
					ok: true,
					status: "no_history",
					code: "HOBO_OK",
					message: `hobo inspect: no deployment history for "${deploymentId}" — run \`hobo up\` first.`,
					data: { ...base, found: false },
				};
			const result = deploymentResult(record, base, emitProgress);
			if (record.mode === "yard" && named.primaryNamedUrl)
				emitProgress(
					`named: ${named.primaryNamedUrl} (${named.namedEndpoints.length} endpoint(s))`,
				);
			return result;
		},
	};
}
