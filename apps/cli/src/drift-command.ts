import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import type { VercelFetch } from "@hobo/cloud-vercel/deployment-client";
import type { CommandModule, CommandResult, YardRuntime } from "@hobo/commands";
import { deploymentIdFor, loadProjectManifest } from "@hobo/commands";
import { currentFenceToken, type IacProgram } from "@hobo/control-plane";
import type { CloudProvider, EventInput, PrincipalRef } from "@hobo-labs/core";
import { must } from "@hobo-labs/core/total-access";
import { PULUMI_STATE_PASSPHRASE_MISSING } from "@hobo-labs/platform-sdk/provisioning/pulumi";
import type { CloudflareFetch } from "./cloudflare-client.js";
import { describeDeployTarget } from "./deploy-preflight.js";
import {
	type DeploymentRecord,
	type DeploymentRecords,
	isLiveDeployment,
	liveDeploymentKeys,
	localStanding,
	unhandledDeploymentMode,
} from "./deployment-records.js";
import { openDeploymentRecords } from "./deployment-records-adapter.js";
import {
	deployEnvironment,
	type EstateResourceState,
	readPulumiEstate,
	selectIacProvider,
	selectPulumiEstateAdapter,
} from "./platform/compose.js";
import { projectScope, visibleDeployment } from "./project-ownership.js";
import type { PulumiAutomationAdapter } from "./pulumi-iac-provider.js";

export interface DriftCommandDeps {
	readonly runtime?: YardRuntime;
	readonly records?: DeploymentRecords;
	readonly providers?: readonly CloudProvider[];
	readonly env?: Record<string, string | undefined>;
	readonly adapter?: PulumiAutomationAdapter;
	readonly vercelFetch?: VercelFetch;
	readonly cloudflareFetch?: CloudflareFetch;
}

export const DRIFT_CHECKED_EVENT = "drift.Checked";
export const DRIFT_DETECTED_EVENT = "drift.Detected";

// domain-view:
export type DriftKind = "missing" | "orphaned" | "diverged";

interface ResourceDrift {
	readonly resource: string;
	readonly status: "in-sync" | DriftKind;
}

const DRIFT_ACTOR: PrincipalRef = { kind: "user", id: "user:drift" };

function isEngineUnavailable(error: Error): error is Error & { code: string } {
	return (
		error instanceof Error && error.name === "PulumiEngineUnavailableError"
	);
}

function withoutIacState(
	record: DeploymentRecord,
	data: {
		readonly command: string;
		readonly backend: string;
		readonly deploymentId: string;
		readonly checked: number;
		readonly live: readonly string[];
	},
): CommandResult {
	switch (record.mode) {
		case "yard":
			return {
				ok: true,
				status: "no_deployment",
				code: "HOBO_OK",
				message: `hobo drift: deployment "${data.deploymentId}" holds no resources to compare.`,
				data,
			};
		case "local":
			return {
				ok: true,
				status: "local",
				code: "HOBO_OK",
				message: `hobo drift: ${record.receipt.bindleName} is ${localStanding(record).line}. A local deployment holds no IaC state to compare.`,
				data: { ...data, mode: "local", primaryUrl: record.receipt.primaryUrl },
			};
		case "promotion":
			return {
				ok: true,
				status: "promotion",
				code: "HOBO_OK",
				message: `hobo drift: HoBo CD promotion ${record.promotion.promotionId} holds this deployment; run \`hobo cd status\` for its state.`,
				data: {
					...data,
					mode: "promotion",
					promotionId: record.promotion.promotionId,
				},
			};
		default:
			return unhandledDeploymentMode(record);
	}
}

export function createDriftCommand(
	deps: DriftCommandDeps = {},
): CommandModule<"drift"> {
	return {
		run: async ({ context, flags, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo drift has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "drift" },
				};
			}

			const env = deployEnvironment(deps.env);
			const target = describeDeployTarget(env);
			const backend =
				env.HOBO_PULUMI_LIVE === "1" ? "pulumi-live" : target.backend;

			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const manifest = await loadProjectManifest(projectDir);
			if (!manifest) {
				return {
					ok: false,
					status: "no_bindle",
					code: "HOBO_NO_BINDLE",
					message:
						"hobo drift found no readable hobo.bindle.json — drift compares the DECLARED bindle against the held state.",
					remediation: [
						"Run `hobo drift` from a directory containing a valid hobo.bindle.json.",
					],
					data: { command: "drift" },
				};
			}
			const declared = Object.keys(manifest.value.resources).sort();

			const deploymentId = deploymentIdFor(projectDir);
			const stream = `deployment:${deploymentId}`;
			const records =
				deps.records ?? openDeploymentRecords({ store: runtime.store });
			const set = await records.read(projectDir, deploymentId);
			const live = liveDeploymentKeys(set.records);
			const { hidden } = await visibleDeployment(runtime.store, projectDir);
			const row = set.records.find((record) => record.mode === "yard")?.view;

			const adapter = selectPulumiEstateAdapter({
				store: runtime.store,
				env,
				...(deps.adapter !== undefined ? { adapter: deps.adapter } : undefined),
			});
			let estate: readonly EstateResourceState[];
			try {
				estate = hidden
					? []
					: adapter !== undefined
						? readPulumiEstate(adapter, deploymentId)
						: Object.entries(row?.resources ?? {})
								.filter(([, lifecycle]) => lifecycle === "provisioned")
								.map(([resource]) =>
									Object.freeze({
										resource,
										stackKey: `${deploymentId}/${resource}`,
										externalId: `recorded:${deploymentId}/${resource}`,
										status: "provisioned",
										outputs: Object.freeze({}),
									}),
								);
			} catch (error) {
				if (error instanceof Error && isEngineUnavailable(error)) {
					return {
						ok: false,
						status: "backend_unavailable",
						code: "HOBO_PULUMI_UNAVAILABLE",
						message: `hobo drift: the live Pulumi backend is unavailable — ${error.message}`,
						remediation:
							error.code === PULUMI_STATE_PASSPHRASE_MISSING
								? [
										"Keep the passphrase this retained workspace was made with in your secret store as HOBO_PULUMI_STATE_PASSPHRASE; hobo reads it from there (PULUMI_CONFIG_PASSPHRASE in the environment is not read).",
									]
								: [
										"Install the pinned pulumi CLI (or unset HOBO_PULUMI_LIVE to use the in-memory lane).",
									],
						data: {
							command: "drift",
							backend,
							deploymentId,
							engineCode: error.code,
						},
					};
				}
				throw error;
			}
			const held = new Map(estate.map((state) => [state.resource, state]));

			if (held.size === 0 && Object.keys(row?.resources ?? {}).length === 0) {
				const data = {
					command: "drift",
					backend,
					deploymentId,
					checked: 0,
					live,
				};
				const other =
					set.records.find(
						(record) => record.mode !== "yard" && isLiveDeployment(record),
					) ?? set.records.find((record) => record.mode !== "yard");
				if (other) return withoutIacState(other, data);
				return {
					ok: true,
					status: "no_deployment",
					code: "HOBO_OK",
					message: `hobo drift: nothing deployed for "${deploymentId}" — run \`hobo up\` (or \`hobo import\`) first.`,
					data,
				};
			}

			const providers = deps.providers ?? [createCloudflareProvider()];
			const iac = selectIacProvider({
				store: runtime.store,
				providers,
				env,
				...(deps.adapter !== undefined ? { adapter: deps.adapter } : undefined),
				...(deps.vercelFetch !== undefined
					? { vercelFetch: deps.vercelFetch }
					: undefined),
				...(deps.cloudflareFetch !== undefined
					? { cloudflareFetch: deps.cloudflareFetch }
					: undefined),
			});

			const providerFor = new Map<string, string>();
			for (const decision of row?.decisions ?? []) {
				providerFor.set(decision.resource, decision.providerId);
			}

			const results: ResourceDrift[] = [];
			for (const resource of declared) {
				if (!held.has(resource)) {
					results.push({ resource, status: "missing" });
					emitProgress(`${resource}: missing (declared but not in state)`);
					continue;
				}
				const providerId = providerFor.get(resource) ?? "";
				const program: IacProgram = {
					programId: `drift-${resource}`,
					deploymentId,
					resourceId: resource,
					provider: providerId,
					driver: providerId,
					action: "preview",
					stackName: `${deploymentId}-${resource}`,
				};
				let drifted: boolean;
				try {
					const report = await iac.refresh(program);
					drifted = report.drift;
				} catch (error) {
					if (error instanceof Error && isEngineUnavailable(error)) {
						return {
							ok: false,
							status: "backend_unavailable",
							code: "HOBO_PULUMI_UNAVAILABLE",
							message: `hobo drift: the live Pulumi backend is unavailable — ${error.message}`,
							data: {
								command: "drift",
								backend,
								deploymentId,
								engineCode: error.code,
							},
						};
					}
					throw error;
				}
				results.push({
					resource,
					status: drifted ? "diverged" : "in-sync",
				});
				emitProgress(`${resource}: ${drifted ? "diverged" : "in-sync"}`);
			}
			for (const state of estate) {
				if (declared.includes(state.resource)) {
					continue;
				}
				results.push({ resource: state.resource, status: "orphaned" });
				emitProgress(`${state.resource}: orphaned (in state but not declared)`);
			}

			const missing = results
				.filter((r) => r.status === "missing")
				.map((r) => r.resource);
			const orphaned = results
				.filter((r) => r.status === "orphaned")
				.map((r) => r.resource);
			const diverged = results
				.filter((r) => r.status === "diverged")
				.map((r) => r.resource);
			const drifted = [...missing, ...orphaned, ...diverged].sort();
			const inSync = drifted.length === 0;

			const events: EventInput[] = [
				{
					type: DRIFT_CHECKED_EVENT,
					data: {
						deploymentId,
						backend,
						checked: results.length,
						missing,
						orphaned,
						diverged,
					},
				},
				...results
					.filter((r) => r.status !== "in-sync")
					.map(
						(r): EventInput => ({
							type: DRIFT_DETECTED_EVENT,
							data: {
								deploymentId,
								resource: r.resource,
								kind: r.status,
							},
						}),
					),
			];
			const { events: existing } = await visibleDeployment(
				runtime.store,
				projectDir,
			);
			const fenceToken = currentFenceToken(runtime.store, stream);
			await runtime.store.append(stream, events, {
				expectedSeq:
					existing.length > 0
						? must(
								existing[existing.length - 1],
								"existing[existing.length - 1]",
							).seq
						: 0,
				actor: DRIFT_ACTOR,
				tenant: (await projectScope(projectDir)).tenant,
				...(fenceToken !== undefined ? { fenceToken } : undefined),
			});

			return {
				ok: true,
				status: inSync ? "in-sync" : "drifted",
				code: "HOBO_OK",
				message: inSync
					? `hobo drift: all ${results.length} resource(s) in sync with ${backend}`
					: `hobo drift: ${drifted.length} of ${results.length} resource(s) drifted (${drifted.join(", ")})`,
				...(inSync
					? undefined
					: {
							remediation: [
								`Run \`hobo up\` to reconcile the drifted resource(s): ${drifted.join(", ")}.`,
							],
						}),
				data: {
					command: "drift",
					backend,
					deploymentId,
					live,
					checked: results.length,
					drifted,
					missing,
					orphaned,
					diverged,
					resources: results,
				},
			};
		},
	};
}
