import {
	manifestHostingPolicy,
	readAccessibleDeployment,
	recordedResources,
} from "@hobo/control-plane";
import {
	createFixtureSession,
	createYardClient,
	DELIVERY_REFUSAL,
	loadSession,
	type ProgressEvent,
	type YardRuntime,
	type YardSession,
} from "@hobo/deployment-client";
import { deploymentIdFor, loadProjectManifest } from "../cloud/manifest.js";
import { parseRecoveryFlags } from "../cloud/recovery-evidence.js";
import { stubResult } from "../cloud/stub.js";
import { deliveryResources, downWhatIf } from "../cloud/what-if.js";
import type { CommandModule } from "../shell/registry.js";

export interface DownCommandDeps {
	readonly runtime?: YardRuntime;
	readonly session?: YardSession;
}

function progressLine(step: ProgressEvent): string {
	return step.resourceId
		? `${step.type} ${step.resourceId}: ${step.detail}`
		: `${step.type}: ${step.detail}`;
}
export function createDownCommand(
	deps: DownCommandDeps = {},
): CommandModule<"down"> {
	return {
		implemented: Boolean(deps.runtime),
		run: async ({ context, flags, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return stubResult("down");
			}

			const recovery = parseRecoveryFlags(flags.recovery ?? []);
			if (!recovery.ok)
				return {
					ok: false,
					status: "usage_error",
					code: "HOBO_USAGE",
					message: `hobo down: ${recovery.message}`,
					remediation: ["Run `hobo down --help` for examples."],
					data: { command: "down" },
				};

			const projectDir = context.projectDir ?? context.cwd;
			const bindle = await loadProjectManifest(projectDir);
			if (!bindle) {
				return stubResult("down");
			}

			await runtime.registry.refresh?.();

			const session =
				deps.session ??
				(await loadSession(projectDir)) ??
				createFixtureSession();
			const deploymentId = deploymentIdFor(projectDir);
			if (flags.whatIf) {
				let wouldDestroy: string[];
				try {
					const history = await readAccessibleDeployment(
						runtime.store,
						deploymentId,
						{ tenant: session.tenant, actor: session.principal },
					);
					const hosted =
						runtime.hostingBudgetRequired ||
						manifestHostingPolicy(bindle).required ||
						history.some((event) => event.type === "hosting.BudgetReserved");
					wouldDestroy = downWhatIf(
						!hosted && runtime.deployment.kind === "cd"
							? await deliveryResources(
									runtime.deployment,
									runtime.store,
									deploymentId,
									{
										tenant: session.tenant,
										actor: session.principal,
									},
								)
							: recordedResources(history),
					);
				} catch (error) {
					return {
						ok: false,
						status: "unavailable",
						code: "HOBO_PREVIEW_UNAVAILABLE",
						message: `hobo down --what-if: ${error instanceof Error ? error.message : String(error)}`,
						remediation: [
							"Wait for the current deployment to converge, then retry the preview.",
						],
						data: { command: "down", deploymentId },
					};
				}
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo down --what-if would destroy ${wouldDestroy.length} resources${wouldDestroy.length > 0 ? ` (${wouldDestroy.join(", ")})` : ""}`,
					data: {
						command: "down",
						deploymentId,
						whatIf: true,
						wouldDestroy,
					},
				};
			}
			const yard = createYardClient(runtime);
			const { result, receipt } = await yard.teardown(bindle, {
				deploymentId,
				session,
				recoveryEvidence: recovery.evidence,
				onProgress: (step) => emitProgress(progressLine(step)),
			});

			if (!receipt)
				for (const step of result.progress)
					if (step.type.startsWith("resource."))
						emitProgress(progressLine(step));

			const destroyed = result.status === "destroyed";
			const missing = result.missingRecoveryEvidence ?? [];
			const unverified = result.unverifiedResources ?? [];
			const handoff = destroyed
				? undefined
				: {
						owner: "deployment-operator",
						...(missing.length > 0
							? {
									limitation:
										"Nothing was destroyed. Teardown needs recovery evidence first.",
									evidenceGap: `No backup, rollback or waiver was given for ${missing.join(", ")}.`,
									nextAction: `Back up each resource or accept its loss, then rerun this command with \`${missing.map((name) => `--recovery ${name}=backup:<reference>`).join(" ")}\`. Use rollback:<reference> for a restore point, or waiver:<reason> if the data can be lost or the resource no longer exists.`,
								}
							: unverified.length > 0
								? {
										limitation: "Teardown completion is unverified.",
										evidenceGap:
											"The provisioning Yard still needs to confirm the affected resources are absent.",
										nextAction: receipt
											? "Inspect these resources in the Yard that provisioned them. Confirm their destruction there or reconcile their physical inventory with the Camp before retrying."
											: "Inspect these resources with their provider. Resolve any uncertain result, or restore a resource that was removed from the Bindle, then rerun `hobo down`.",
									}
								: {
										limitation: "Teardown completion is unverified.",
										evidenceGap:
											"A terminal teardown result has not been recorded.",
										nextAction:
											"Inspect the Camp with `hobo cd status` and the progress above, fix the cause, then rerun `hobo down`.",
									}),
					};

			return {
				ok: destroyed,
				status: result.status,
				code: destroyed
					? "HOBO_OK"
					: missing.length > 0
						? DELIVERY_REFUSAL.teardownEvidenceMissing
						: unverified.length > 0
							? DELIVERY_REFUSAL.teardownUnverified
							: "HOBO_DOWN_INCOMPLETE",
				message: destroyed
					? `hobo down destroyed ${result.destroyed.length} resources (${result.destroyed.join(", ")})`
					: missing.length > 0
						? `hobo down destroyed nothing: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no recovery evidence.`
						: unverified.length > 0
							? `Teardown could not be verified for ${unverified.join(", ")}.`
							: `hobo down needs attention (status ${result.status})`,
				remediation: handoff ? [handoff.nextAction] : [],
				data: {
					command: "down",
					deploymentId,
					destroyed: result.destroyed,
					unverifiedResources: result.unverifiedResources,
					missingRecoveryEvidence: result.missingRecoveryEvidence,
					progress: result.progress,
					identity: session.principal.id,
					delivery: receipt,
					...(handoff === undefined ? undefined : { handoff }),
				},
			};
		},
	};
}
