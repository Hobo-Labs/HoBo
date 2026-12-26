import { fromJson } from "@bufbuild/protobuf";
import { CliError, type YardRuntime, type YardSession } from "@hobo/commands";
import {
	canonicalHostingEvidence,
	createHostingPlanningPass,
	createHostingTransitionCoordinator,
	createHostingTransitionPlan,
	type DeployResultPlanned,
	HostingTransitionAction,
	type HostingTransitionCoordinatorOptions,
	HostingTransitionPhase,
	type HostingTransitionPlanInput,
	HostingTransitionPlanSchema,
	type HostingTransitionState,
	hashDeploymentPlan,
} from "@hobo/control-plane";
import { isJsonObject } from "./json.js";
import type {
	HostingTeardownScope,
	ResolverHostingTransitionProvider,
} from "./resolver-hosting-provider.js";

type DownResult = Awaited<
	ReturnType<NonNullable<YardRuntime["hostingExecution"]>["down"]>
>;
type DownProgress = DownResult["progress"];

export interface ProductionHostingExecutionOptions
	extends HostingTransitionCoordinatorOptions {
	readonly provider: HostingTransitionCoordinatorOptions["provider"] &
		Partial<
			Pick<
				ResolverHostingTransitionProvider,
				| "describeTeardown"
				| "checkTeardown"
				| "unconfirmedTeardown"
				| "unconfirmedRoute"
			>
		>;
	readonly templates: ReadonlyMap<string, HostingTransitionPlanInput>;
	readonly maximumStepsPerResume?: number;
	readonly decommissionTemplates?: ReadonlyMap<
		string,
		HostingTransitionPlanInput
	>;
	readonly budgetId?: string;
}

export function createProductionHostingExecution(
	options: ProductionHostingExecutionOptions,
) {
	const coordinator = createHostingTransitionCoordinator({
		...options,
		async authorize(request) {
			if (
				request.reason === "restore" ||
				(request.reason === "retirement" &&
					request.plan.intent === "decommission")
			)
				await checkTeardown(request.plan);
			return options.authorize(request);
		},
	});
	const maximumSteps = options.maximumStepsPerResume ?? 32;
	if (
		!Number.isSafeInteger(maximumSteps) ||
		maximumSteps < 1 ||
		maximumSteps > 256
	)
		throw new Error("hosting worker requires a bounded step budget");
	const plans = new Map(
		[...options.templates].map(([id, input]) => [id, structuredClone(input)]),
	);
	const retirements = new Map(
		[...(options.decommissionTemplates ?? [])].map(([id, input]) => [
			id,
			structuredClone(input),
		]),
	);
	function sessionAllowed(session: YardSession) {
		if (
			session.tenant !== options.context.tenantId ||
			session.principal.id !== options.context.actor.id ||
			session.principal.kind !== options.context.actor.kind
		)
			throw new Error(
				"hosting command principal differs from the authenticated runtime scope",
			);
	}
	function template(deploymentId: string) {
		const input = plans.get(deploymentId);
		if (!input)
			throw new Error(
				"deployment has no approved hosting execution configuration",
			);
		if (
			!input.transitionId ||
			input.deploymentId !== deploymentId ||
			input.tenantId !== options.context.tenantId
		)
			throw new Error(
				"hosting execution configuration belongs to another deployment or tenant",
			);
		return input;
	}
	async function activeTransition(deploymentId: string) {
		const retirement = retirements.get(deploymentId);
		if (
			retirement?.transitionId &&
			(await coordinator.load(retirement.transitionId))
		)
			return retirement.transitionId;
		return template(deploymentId).transitionId ?? "";
	}
	async function resume(transitionId: string): Promise<HostingTransitionState> {
		let state = await coordinator.load(transitionId);
		if (!state) throw new Error("unknown hosting transition");
		for (let step = 0; step < maximumSteps; step += 1) {
			const version = state.version;
			if (
				[
					HostingTransitionPhase.SETTLED,
					HostingTransitionPhase.RESTORED,
					HostingTransitionPhase.BLOCKED,
				].includes(state.phase)
			)
				break;
			if (
				[
					HostingTransitionPhase.PROPOSED,
					HostingTransitionPhase.RESERVING,
				].includes(state.phase)
			)
				state = await coordinator.reserve(transitionId);
			else if (state.operation) {
				if (state.operation.nextObservationAtMs > options.nowMs()) break;
				state =
					!state.operation.mutationDispatched &&
					(!state.cancelRequested ||
						state.phase === HostingTransitionPhase.RESTORING) &&
					![
						HostingTransitionPhase.VERIFYING,
						HostingTransitionPhase.SETTLING,
					].includes(state.phase)
						? await coordinator.dispatch(transitionId)
						: await coordinator.observe(transitionId);
			} else break;
			if (state.version === version) break;
		}
		return state;
	}
	async function admission(admitted: DeployResultPlanned) {
		if (
			hashDeploymentPlan(admitted.plan) !== admitted.planHash ||
			!admitted.hostingReservationId
		)
			throw new Error(
				"hosting admission requires an exact funded deployment artifact",
			);
		let financial:
			| ReturnType<typeof fromJson<typeof HostingTransitionPlanSchema>>
			| undefined;
		let planned = false;
		for await (const event of options.store.read(
			`deployment:${admitted.deploymentId}`,
		)) {
			if (event.tenant !== options.context.tenantId)
				throw new Error("foreign deployment admission history");
			const data = event.data;
			if (!isJsonObject(data)) continue;
			if (
				event.type === "deployment.Planned" &&
				data.planHash === admitted.planHash &&
				canonicalHostingEvidence(data.plan) ===
					canonicalHostingEvidence(admitted.plan)
			)
				planned = true;
			if (
				event.type === "hosting.BudgetReserved" &&
				data.reservationId === admitted.hostingReservationId &&
				isJsonObject(data.commitment)
			)
				financial = fromJson(HostingTransitionPlanSchema, {
					commitment: JSON.parse(JSON.stringify(data.commitment)),
				});
		}
		if (!planned || !financial?.commitment)
			throw new Error(
				"deployment plan and financial admission are not durably recorded",
			);
		return financial.commitment;
	}
	function finishing(action: HostingTransitionAction) {
		return (
			action === HostingTransitionAction.RETIRE ||
			action === HostingTransitionAction.SETTLE
		);
	}
	async function orRefuse<T>(read: () => Promise<T>): Promise<T> {
		try {
			return await read();
		} catch (error) {
			if (error instanceof CliError) throw error;
			throw new CliError(
				`hosting teardown was refused: ${error instanceof Error ? error.message : String(error)}`,
				1,
				"HOBO_HOSTING_EVIDENCE_INVALID",
				[
					"Fix the cause, then rerun `hobo down`. If it cannot be fixed, delete the deployment's resources at their provider.",
				],
			);
		}
	}
	async function checkTeardown(
		plan: NonNullable<HostingTransitionState["plan"]>,
	) {
		await orRefuse(async () => options.provider.checkTeardown?.(plan));
	}
	async function teardownScope(
		plan: HostingTransitionState["plan"],
		settled: boolean,
	): Promise<{
		scope?: HostingTeardownScope | undefined;
		progress: DownProgress;
	}> {
		if (!plan) return { progress: [] };
		const describe = async () => options.provider.describeTeardown?.(plan);
		if (!settled) return { scope: await orRefuse(describe), progress: [] };
		try {
			return { scope: await describe(), progress: [] };
		} catch (error) {
			return {
				progress: [
					{
						type: "resource.KeptUnknown",
						detail: `the list of kept resources could not be read: ${error instanceof Error ? error.message : String(error)}`,
					},
				],
			};
		}
	}
	async function sourceRemains(plan: HostingTransitionState["plan"]) {
		const { scope } = await teardownScope(plan, true);
		return scope
			? !scope.firstInstall
			: Boolean(plan?.sourceIncarnationId || plan?.sourceLiabilities.length);
	}
	async function unconfirmed(
		{
			plan,
			operation,
			reservationId,
			sourceRetirementConfirmed,
		}: HostingTransitionState,
		installRemoved = false,
	) {
		if (!plan || !operation) return [];
		const deleting =
			operation.mutationDispatched &&
			(plan.intent === "decommission"
				? !sourceRetirementConfirmed
				: operation.action === HostingTransitionAction.RESTORE);
		const settling =
			installRemoved && operation.action === HostingTransitionAction.SETTLE;
		if (!deleting && !settling) return [];
		return [
			...((await options.provider.unconfirmedTeardown?.({
				plan,
				operation,
				reservationId,
				fenceToken: options.context.fenceToken,
				signal: AbortSignal.timeout(plan.operationTimeoutMs),
			})) ?? []),
		];
	}
	function unverified(names: readonly string[], caution = ""): DownProgress {
		return names.map((resourceId) => ({
			type: "resource.OutcomeUnverified",
			resourceId,
			detail: `its deletion is not confirmed and \`hobo down\` does not send it again; ${caution}delete it at the provider if it still exists, then rerun \`hobo down\` to confirm`,
		}));
	}
	function blocked(
		state: HostingTransitionState,
		removed = false,
	): DownProgress {
		if (state.phase !== HostingTransitionPhase.BLOCKED) return [];
		if (
			state.sourceRetirementConfirmed &&
			state.plan?.intent === "decommission"
		)
			return [
				{
					type: "resource.BudgetHeld",
					detail: `BLOCKED: ${state.blockedReason}; the resources are deleted and no new decommission template is needed; budget reservation ${state.reservationId} stays held until its owner settles it against the provider's final bill`,
				},
			];
		const action = removed
			? state.compensationCleanupConfirmed
				? "nothing is left to delete; rerun `hobo down` to check the final bill"
				: "nothing is left to delete, so no rerun is needed"
			: state.plan?.intent === "decommission"
				? `fix the cause, approve a decommission template with a new transition ID, then rerun \`hobo down\`; budget reservation ${state.reservationId} of this attempt stays held until its owner settles it`
				: `fix the cause and rerun \`hobo down\`; if it stays blocked, delete what the deployment created at its provider and have the owner of budget reservation ${state.reservationId} settle it`;
		return [
			{
				type: "resource.TeardownBlocked",
				detail: `BLOCKED: ${state.blockedReason}; ${action}`,
			},
		];
	}
	function awaitingBill({ blockedReason }: HostingTransitionState) {
		return `the resources are deleted; waiting for the final bill, so rerun \`hobo down\` to check it again: ${blockedReason}`;
	}
	async function retired(
		deploymentId: string,
		plan: HostingTransitionState["plan"],
		observed?: HostingTransitionState,
	): Promise<DownResult> {
		const settled = observed?.phase === HostingTransitionPhase.SETTLED;
		const { scope, progress } = await teardownScope(plan, settled);
		const open = observed ? await unconfirmed(observed) : [];
		if (
			plan &&
			(settled ||
				observed?.sourceRetirementConfirmed ||
				observed?.operation?.mutationDispatched)
		) {
			const restored =
				plan.sourceIncarnationId === template(deploymentId).sourceIncarnationId;
			const route = await options.provider.unconfirmedRoute?.(
				plan,
				restored ? "source" : "target",
			);
			if (route) open.push(route);
		}
		const billing =
			observed?.sourceRetirementConfirmed &&
			!settled &&
			observed.phase !== HostingTransitionPhase.BLOCKED;
		return {
			status:
				settled && !scope?.irremovable && !open.length
					? "destroyed"
					: "needs-human",
			deploymentId,
			destroyed: [],
			...(open.length ? { unverifiedResources: open } : undefined),
			progress: [
				{
					type: "hosting.DecommissionObserved",
					detail: billing
						? awaitingBill(observed)
						: observed
							? observed.blockedReason
							: "nothing was deleted",
				},
				...(observed ? blocked(observed) : []),
				...unverified(open),
				...progress,
				...(scope?.kept ?? []).map((resourceId) => ({
					type: "resource.Kept",
					resourceId,
					detail: `not deleted: there is no record that this deployment created it, so it keeps running and billing at its provider${scope?.irremovable ? "; the deployment cannot be retired while it is there, so delete it at its provider if it is no longer needed" : ""}`,
				})),
			],
		};
	}
	function nextStep({ operation, phase }: HostingTransitionState) {
		if (!operation || operation.action === HostingTransitionAction.RESTORE)
			return "";
		if (finishing(operation.action))
			return "the deployment is still running: rerun `hobo down` after this deployment settles, with an approved decommission template";
		return phase === HostingTransitionPhase.BLOCKED
			? ""
			: `the current deployment step can still finish: rerun \`hobo down\` after ${new Date(operation.deadlineAtMs).toISOString()}`;
	}
	async function cancelled(
		deploymentId: string,
		observed: HostingTransitionState,
	): Promise<DownResult> {
		const finished =
			observed.phase === HostingTransitionPhase.SETTLED &&
			observed.compensationCleanupConfirmed;
		const removing =
			observed.compensationCleanupConfirmed ||
			(observed.operation?.action === HostingTransitionAction.RESTORE &&
				observed.operation.mutationDispatched);
		const { scope } = removing
			? await teardownScope(
					observed.plan,
					observed.compensationCleanupConfirmed,
				)
			: { scope: undefined };
		const cleaned = observed.compensationCleanupConfirmed;
		const install = scope?.firstInstall === true;
		const open = await unconfirmed(observed, install && cleaned);
		if (finished && observed.plan) {
			const route = await options.provider.unconfirmedRoute?.(
				observed.plan,
				"target",
			);
			if (route) open.push(route);
		}
		const absent =
			options.provider.unconfirmedTeardown !== undefined &&
			install &&
			!open.length;
		const removed = absent && observed.lastObservation?.targetRetired === true;
		const step = install && cleaned ? "" : nextStep(observed);
		return {
			status: finished && !open.length ? "destroyed" : "needs-human",
			deploymentId,
			destroyed: [],
			...(open.length ? { unverifiedResources: open } : undefined),
			progress: [
				{
					type: "hosting.TransitionObserved",
					detail: finished
						? "the resources are deleted and the final bill is settled"
						: removed && cleaned
							? awaitingBill(observed)
							: [
									observed.blockedReason,
									absent && !removed
										? "nothing is left to delete; rerun `hobo down` to confirm it"
										: step,
								]
									.filter(Boolean)
									.join("; "),
				},
				...blocked(observed, removed),
				...(removed && !cleaned
					? [
							{
								type: "resource.BudgetHeld",
								detail: `everything the failed install created is deleted; budget reservation ${observed.reservationId} stays held until its owner settles it against the provider's final bill`,
							},
						]
					: []),
				...unverified(
					open,
					scope?.firstInstall
						? ""
						: "check that traffic is back on the earlier version, ",
				),
			],
		};
	}
	const execution: NonNullable<YardRuntime["hostingExecution"]> = {
		async up({ admission: admitted, session }) {
			sessionAllowed(session);
			const reservationId = admitted.hostingReservationId;
			if (!reservationId)
				throw new Error("hosting execution requires a reservation");
			const input = template(admitted.deploymentId);
			const retirement = retirements.get(admitted.deploymentId);
			if (
				retirement?.transitionId &&
				(await coordinator.load(retirement.transitionId))
			)
				throw new Error(
					"deployment incarnation is retiring or retired; a new approved transition and native incarnation are required",
				);
			const commitment = await admission(admitted);
			const plan = createHostingTransitionPlan({
				...input,
				planDigest: "",
				targetPlanId: admitted.planHash,
				financialPlanHash: admitted.planHash,
				existingReservationId: reservationId,
				commitment,
			});
			const proposed = await coordinator.propose(plan);
			if (
				proposed.cancelRequested &&
				proposed.phase !== HostingTransitionPhase.SETTLED
			)
				return {
					status: "needs-human",
					deploymentId: admitted.deploymentId,
					planHash: admitted.planHash,
					plan: admitted.plan,
					provisioned: [],
					progress: [
						{
							type: "hosting.TransitionObserved",
							detail: "teardown was requested; run `hobo down`",
						},
					],
				};
			const state = await resume(plan.transitionId);
			const complete = state.phase === HostingTransitionPhase.SETTLED;
			return {
				status: complete
					? state.restorationConfirmed
						? "rolled-back"
						: "deployed"
					: state.phase === HostingTransitionPhase.BLOCKED
						? "needs-human"
						: "waiting",
				deploymentId: admitted.deploymentId,
				planHash: admitted.planHash,
				plan: admitted.plan,
				provisioned:
					complete && !state.restorationConfirmed
						? admitted.plan.resources.map((resource) => resource.name)
						: [],
				progress: [
					{
						type: "hosting.TransitionObserved",
						detail: `${HostingTransitionPhase[state.phase]}: ${state.blockedReason}`,
					},
				],
			};
		},
		async down({ deploymentId, session, bindle }) {
			sessionAllowed(session);
			const input = template(deploymentId);
			const priorRetirement = retirements.get(deploymentId);
			const retiring =
				priorRetirement?.transitionId &&
				(await coordinator.load(priorRetirement.transitionId));
			if (retiring) {
				const { scope } = await teardownScope(
					retiring.plan,
					retiring.phase === HostingTransitionPhase.SETTLED,
				);
				if (
					scope?.irremovable &&
					!retiring.sourceRetirementConfirmed &&
					!retiring.operation?.mutationDispatched
				)
					return retired(deploymentId, retiring.plan);
				const observed = await resume(priorRetirement.transitionId ?? "");
				return retired(deploymentId, observed.plan, observed);
			}
			let state = await coordinator.load(input.transitionId ?? "");
			if (!state)
				throw new CliError(
					"cannot teardown an unrecorded hosting transition",
					1,
					"HOBO_HOSTING_UNKNOWN",
					[
						`Check \`hobo cd hosting-status ${deploymentId}\` in the Yard that ran \`hobo up\`, then rerun \`hobo down\` there.`,
					],
				);
			if (state.phase !== HostingTransitionPhase.SETTLED) {
				const { plan, operation, phase } = state;
				const ending = operation !== undefined && finishing(operation.action);
				if (!ending || phase === HostingTransitionPhase.BLOCKED) {
					if (
						plan &&
						operation &&
						!ending &&
						!(
							operation.action === HostingTransitionAction.RESTORE &&
							operation.mutationDispatched
						)
					)
						await checkTeardown(plan);
					await coordinator.cancel(
						input.transitionId ?? "",
						"operator requested hosting teardown",
					);
				}
				state = await resume(input.transitionId ?? "");
			}
			if (
				state.phase === HostingTransitionPhase.SETTLED &&
				!(state.restorationConfirmed && !(await sourceRemains(state.plan)))
			) {
				const running = state.restorationConfirmed
					? {
							artifact: state.plan?.sourcePlanId,
							incarnation: state.plan?.sourceIncarnationId,
						}
					: {
							artifact: state.plan?.targetPlanId,
							incarnation: state.plan?.transitionId,
						};
				const retirement = retirements.get(deploymentId);
				if (
					retirement?.intent !== "decommission" ||
					!options.budget.resolve ||
					!options.budgetId
				)
					throw new CliError(
						"hosting teardown requires approved decommission policy and trusted cleanup quotes",
						1,
						"HOBO_HOSTING_NOT_CONFIGURED",
						[
							`Add a decommission template for ${deploymentId}, its budget ID and cleanup quotes to the hosting configuration, then rerun \`hobo down\`.`,
						],
					);
				if (
					retirement.sourcePlanId !== running.artifact ||
					retirement.sourceIncarnationId !== running.incarnation ||
					retirement.deploymentId !== deploymentId ||
					retirement.tenantId !== session.tenant
				)
					throw new CliError(
						"decommission policy does not name the active deployment artifact",
						1,
						"HOBO_HOSTING_NOT_CONFIGURED",
						[
							`Approve a decommission template for artifact ${running.artifact} of transition ${running.incarnation}, which is still running, then rerun \`hobo down\`.`,
						],
					);
				const quoteRequest = {
					budgetId: options.budgetId,
					tenantId: session.tenant,
					bindle,
					objective: "min-cost",
					intent: "decommission" as const,
					sourcePlanId: retirement.sourcePlanId ?? "",
					sourceIncarnationId: retirement.sourceIncarnationId ?? "",
				};
				const evidence = await options.budget.resolve(quoteRequest);
				if (
					evidence.budget.tenantId !== session.tenant ||
					evidence.budget.budgetId !== options.budgetId
				)
					throw new CliError(
						"cleanup quote belongs to another tenant or budget",
						1,
						"HOBO_HOSTING_EVIDENCE_INVALID",
						[
							`Have the budget authority quote the cleanup for budget ${options.budgetId}, then rerun \`hobo down\`.`,
						],
					);
				const pass = createHostingPlanningPass(evidence);
				for (const usage of evidence.usages) {
					const quotes = evidence.quotes.filter(
						(row) => row.resourceName === usage.resourceName,
					);
					const quote = quotes[0];
					if (
						quotes.length !== 1 ||
						!quote?.components?.some(
							(component) => component.costClass === "cleanup",
						)
					)
						throw new CliError(
							"decommission requires exact resource-owned bounded cleanup quote components",
							1,
							"HOBO_HOSTING_EVIDENCE_INVALID",
							[
								`Have the budget authority return one quote with a cleanup component for ${usage.resourceName}, then rerun \`hobo down\`.`,
							],
						);
					pass.commit(usage.resourceName, {
						id: quote.definitionId,
						providerId: quote.providerId,
						port: "hosting",
						features: [],
						regions: [],
						specificity: 0,
						priority: 0,
						cost: {
							sku: quote.definitionId,
							unit: quote.billingUnit,
							marginalPrice: "0",
						},
						satisfies: () => ({ kind: "full" }),
					});
				}
				const financial = fromJson(HostingTransitionPlanSchema, {
					commitment: JSON.parse(canonicalHostingEvidence(pass.commitment())),
				}).commitment;
				if (!financial) throw new Error("cleanup commitment is missing");
				const approved = createHostingTransitionPlan({
					...retirement,
					planDigest: "",
					existingReservationId: "",
					financialPlanHash: "",
					commitment: financial,
				});
				const { scope } = await teardownScope(approved, false);
				if (scope?.irremovable) return retired(deploymentId, approved);
				await checkTeardown(approved);
				await coordinator.propose(approved);
				const observed = await resume(approved.transitionId);
				return retired(deploymentId, observed.plan, observed);
			}
			return cancelled(deploymentId, state);
		},
	};
	return {
		execution,
		resume,
		async status(deploymentId: string) {
			return coordinator.load(await activeTransition(deploymentId));
		},
		async cancel(
			deploymentId: string,
			reason = "operator requested hosting cancellation",
		) {
			return coordinator.cancel(await activeTransition(deploymentId), reason);
		},
		async resumeDeployment(deploymentId: string) {
			return resume(await activeTransition(deploymentId));
		},
		async resumeMutation(deploymentId: string) {
			return coordinator.resumeMutation(await activeTransition(deploymentId));
		},
	};
}
