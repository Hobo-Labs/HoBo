import { loadBindleDefinition } from "@hobo/app-loader";
import type { BindleDefinition } from "@hobo/bindles";
import type { CommandResult } from "@hobo/cli-shell";
import {
	manifestHostingPolicy,
	parseDeploymentMode,
	readAccessibleDeployment,
	recordedResources,
} from "@hobo/control-plane";
import type { ParsedExecutionEvidence } from "@hobo/core/execution-evidence";
import {
	createFixtureSession,
	createYardClient,
	loadSession,
	planHostingAuthoritatively,
	sessionScope,
	type YardPreflightRuntime,
	type YardRuntime,
	type YardSession,
} from "@hobo/deployment-client";
import {
	BILLING_FILE,
	billingLines,
	projectBilling,
} from "../cloud/billing.js";
import { definitionBoundaryRefusal } from "../cloud/boundaries.js";
import {
	COST_BOOK_FILE,
	costLines,
	projectCostsAndQuotes,
} from "../cloud/costs.js";
import { labelExecution, withExecution } from "../cloud/execution.js";
import { deploymentIdFor, resolveProjectManifest } from "../cloud/manifest.js";
import { stubResult } from "../cloud/stub.js";
import {
	changeSummaryLine,
	deliveryResources,
	upWhatIf,
} from "../cloud/what-if.js";
import type { CommandModule } from "../shell/registry.js";

export interface PlanCommandDeps {
	readonly execution?: ParsedExecutionEvidence;
	readonly executionForPlan?: (
		componentHost: string,
		source: BindleDefinition | null,
	) => ParsedExecutionEvidence;
	readonly runtime?: YardRuntime;
	readonly preflightRuntime?: YardPreflightRuntime;
	readonly session?: YardSession;
	readonly now?: () => number;
}

export function createPlanCommand(
	deps: PlanCommandDeps = {},
): CommandModule<"plan"> {
	const command: CommandModule<"plan"> = {
		implemented: Boolean(deps.runtime || deps.preflightRuntime),
		run: async ({ context, flags, args }) => {
			const { runtime, preflightRuntime } = deps;
			if (!runtime && !preflightRuntime) {
				return stubResult("plan");
			}
			let mode: ReturnType<typeof parseDeploymentMode>;
			try {
				mode = parseDeploymentMode(flags.mode);
			} catch (error) {
				return {
					ok: false,
					status: "usage_error",
					code: "HOBO_USAGE",
					message: `hobo plan: ${error instanceof Error ? error.message : String(error)}`,
					remediation: ["Pass --mode incremental or --mode complete."],
				};
			}
			const projectDir = context.projectDir ?? context.cwd;
			const { manifest: bindle, fromArtifact } =
				await resolveProjectManifest(projectDir);
			if (!bindle) {
				return stubResult("plan");
			}

			const definition = await loadBindleDefinition(projectDir);
			const boundary = definitionBoundaryRefusal(definition, "plan");
			if (boundary !== undefined) return boundary;

			const deploymentId = deploymentIdFor(projectDir);
			const now = (deps.now ?? Date.now)();
			let costs: Awaited<ReturnType<typeof projectCostsAndQuotes>>;
			try {
				costs = await projectCostsAndQuotes(projectDir, bindle, {
					now,
					...(flags.region ? { region: flags.region } : undefined),
				});
			} catch (error) {
				return {
					ok: false,
					status: "rejected",
					code: "HOBO_PLAN_COSTS_INVALID",
					message: `hobo plan: ${COST_BOOK_FILE} is not valid: ${error instanceof Error ? error.message : String(error)}`,
					remediation: [`Correct ${COST_BOOK_FILE} and retry.`],
					data: { command: "plan", deploymentId },
				};
			}
			let billing: Awaited<ReturnType<typeof projectBilling>>;
			try {
				billing = await projectBilling(projectDir, now);
			} catch (error) {
				return {
					ok: false,
					status: "rejected",
					code: "HOBO_PLAN_BILLING_INVALID",
					message: `hobo plan: ${BILLING_FILE} is not valid: ${error instanceof Error ? error.message : String(error)}`,
					remediation: [`Correct ${BILLING_FILE} and retry.`],
					data: { command: "plan", deploymentId },
				};
			}
			const budgetId =
				flags.budgetId ??
				preflightRuntime?.defaultHostingBudgetId ??
				runtime?.defaultHostingBudgetId;
			const hosted = Boolean(
				preflightRuntime ||
					budgetId ||
					runtime?.hostingBudgetRequired ||
					manifestHostingPolicy(bindle).required,
			);
			if (hosted && (args.length || flags.camp || flags.target))
				return {
					ok: false,
					status: "rejected",
					code: "HOBO_PLAN_TARGET_UNAVAILABLE",
					message:
						"The configured hosting authority cannot verify that target selector",
					remediation: ["Select the intended project with --cwd and retry."],
				};
			if (flags.mode && hosted)
				return {
					ok: false,
					status: "rejected",
					code: "HOBO_DEPLOYMENT_MODE_UNSUPPORTED",
					message: "Budgeted hosting does not support --mode.",
					remediation: ["Omit --mode for this hosting deployment."],
					data: { command: "plan", deploymentId },
				};
			if (!preflightRuntime) await runtime?.registry.refresh?.();
			const session = deps.session ?? (await loadSession(projectDir));
			if (preflightRuntime && !session)
				return {
					ok: false,
					status: "rejected",
					code: "HOBO_HOSTING_SESSION_REQUIRED",
					message: "Log in to the hosting Yard before planning this deployment",
					remediation: ["Authenticate with hobo login and retry."],
				};
			const config = {
				...(budgetId ? { budgetId } : undefined),
				...(flags.region ? { region: flags.region } : undefined),
			};
			const rendered =
				preflightRuntime && session
					? await planHostingAuthoritatively(preflightRuntime, bindle, {
							deploymentId,
							session,
							config,
						})
					: runtime && hosted
						? await planHostingAuthoritatively(runtime, bindle, {
								deploymentId,
								session: session ?? createFixtureSession(),
								config,
							})
						: runtime
							? createYardClient(runtime).plan(bindle, { deploymentId, config })
							: undefined;
			if (!rendered) return stubResult("plan");

			if (!rendered.ok) {
				return {
					ok: false,
					status: "rejected",
					code: "HOBO_PLAN_REJECTED",
					message: `hobo plan rejected: ${rendered.reason}`,
					remediation: rendered.remediations.map(
						(item) => `${item.resource} (${item.code}): ${item.remediation}`,
					),
					data: {
						command: "plan",
						deploymentId,
						reason: rendered.reason,
						remediations: rendered.remediations,
					},
				};
			}

			const journaledRuntime = preflightRuntime ? undefined : runtime;
			let changes: ReturnType<typeof upWhatIf> | undefined;
			if (journaledRuntime) {
				try {
					const scope = sessionScope(session ?? createFixtureSession());
					const recorded =
						!hosted && journaledRuntime.deployment.kind === "cd"
							? await deliveryResources(
									journaledRuntime.deployment,
									journaledRuntime.store,
									deploymentId,
									scope,
								)
							: recordedResources(
									await readAccessibleDeployment(
										journaledRuntime.store,
										deploymentId,
										scope,
									),
								);
					changes = upWhatIf(recorded, rendered.plan, mode);
				} catch (error) {
					return {
						ok: false,
						status: "unavailable",
						code: "HOBO_PREVIEW_UNAVAILABLE",
						message: `hobo plan: ${error instanceof Error ? error.message : String(error)}`,
						remediation: [
							"Wait for the current deployment to converge, then retry the preview.",
						],
						data: { command: "plan", deploymentId },
					};
				}
			}
			const result: CommandResult = {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: `hobo plan ok (${rendered.resources.length} resources, ${changes ? `${changeSummaryLine(changes)}, ` : "placement only, "}planHash ${rendered.planHash})${costs ? `\n${costLines(costs.statement)}` : ""}${billing ? `\n${billingLines(billing)}` : ""}`,
				data: {
					command: "plan",
					deploymentId,
					planHash: rendered.planHash,
					dependencyOrder: rendered.dependencyOrder,
					resources: rendered.resources,
					plan: rendered.plan,
					changes,
					...(costs
						? { costs: costs.statement, quotes: costs.quotes }
						: undefined),
					...(billing ? { billing } : undefined),
				},
			};
			const execution = deps.executionForPlan?.(
				bindle.value.componentHost.kind,
				fromArtifact ? null : definition,
			);
			return execution ? labelExecution("plan", result, execution) : result;
		},
	};
	return withExecution("plan", command, () => deps.execution);
}
