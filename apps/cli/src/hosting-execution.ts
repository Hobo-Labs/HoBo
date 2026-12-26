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
	hostingAdapterContractDigest,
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
				"describeTeardown" | "continueTeardown"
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
	const coordinator = createHostingTransitionCoordinator(options);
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
	async function teardownScope(
		plan: HostingTransitionState["plan"],
		settled: boolean,
	): Promise<{ scope?: HostingTeardownScope; progress: DownProgress }> {
		if (!plan || !options.provider.describeTeardown) return { progress: [] };
		try {
			return {
				scope: await options.provider.describeTeardown(plan),
				progress: [],
			};
		} catch (error) {
			if (!settled && error instanceof CliError) throw error;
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
	async function withinDeadline(
		timeoutMs: number,
		work: (signal: AbortSignal) => Promise<void>,
	) {
		const abort = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				work(abort.signal),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						abort.abort();
						reject(new Error("the cleanup deadline expired"));
					}, timeoutMs);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	async function sendUnattemptedDeletes(state: HostingTransitionState) {
		const { plan, operation } = state;
		const provider = options.provider;
		const retiring = plan?.intent === "decommission";
		if (
			!plan?.commitment ||
			!provider.continueTeardown ||
			!operation?.mutationDispatched ||
			operation.action !==
				(retiring
					? HostingTransitionAction.RETIRE
					: HostingTransitionAction.RESTORE) ||
			state.phase === HostingTransitionPhase.BLOCKED ||
			(retiring
				? state.sourceRetirementConfirmed
				: !state.cancelRequested || state.lastObservation?.targetRetired)
		)
			return;
		const at = options.nowMs();
		const deadlineAtMs = Math.min(
			at + plan.operationTimeoutMs,
			...(retiring ? [plan.horizonEndMs, plan.commitment.validUntilMs] : []),
		);
		if (deadlineAtMs <= at)
			throw new Error("the approved cleanup window has expired");
		if (hostingAdapterContractDigest(provider) !== plan.adapterContractDigest)
			throw new Error(
				"the hosting configuration changed after this operation was approved",
			);
		const grant = await options.budget.lookup({
			reservationId: state.reservationId,
			tenantId: plan.tenantId,
			commitmentHash: plan.commitment.commitmentHash,
		});
		if (
			!["held", "uncertain"].includes(grant.status) ||
			grant.reservedMicros < plan.commitment.reservedMicros ||
			grant.executionDigest !== plan.planDigest ||
			grant.financialPlanHash !== (plan.financialPlanHash || plan.planDigest)
		)
			throw new Error("the budget reservation no longer covers this cleanup");
		const request = {
			plan,
			operation: { ...operation, deadlineAtMs },
			reservationId: state.reservationId,
			fenceToken: options.context.fenceToken,
		};
		const authorization = await options.authorize({
			...request,
			reason: retiring ? "retirement" : "restore",
		});
		if (!authorization.allowed)
			throw new Error(authorization.reason ?? "policy refused the cleanup");
		await withinDeadline(deadlineAtMs - at, async (signal) =>
			provider.continueTeardown?.({ ...request, signal }),
		);
	}
	async function continueCleanup(
		state: HostingTransitionState,
	): Promise<DownProgress> {
		try {
			await sendUnattemptedDeletes(state);
			return [];
		} catch (error) {
			return [
				{
					type: "resource.CleanupInterrupted",
					detail: `${error instanceof Error ? error.message : String(error)}; rerun \`hobo down\` to send the deletes that were never sent`,
				},
			];
		}
	}
	async function retired(
		deploymentId: string,
		observed: HostingTransitionState,
		interruption: DownProgress = [],
	): Promise<DownResult> {
		const settled = observed.phase === HostingTransitionPhase.SETTLED;
		const { scope, progress } = await teardownScope(observed.plan, settled);
		return {
			status: settled ? "destroyed" : "needs-human",
			deploymentId,
			destroyed: [],
			progress: [
				{
					type: "hosting.DecommissionObserved",
					detail: observed.blockedReason,
				},
				...(settled ? [] : interruption),
				...progress,
				...(scope?.kept ?? []).map((resourceId) => ({
					type: "resource.Kept",
					resourceId,
					detail:
						"not deleted: there is no record that this deployment created it, so it keeps running and billing at its provider",
				})),
			],
		};
	}
	async function cancelled(
		deploymentId: string,
		observed: HostingTransitionState,
		interruption: DownProgress = [],
	): Promise<DownResult> {
		const finished =
			observed.phase === HostingTransitionPhase.SETTLED &&
			observed.compensationCleanupConfirmed;
		const observation = {
			type: "hosting.TransitionObserved",
			detail: observed.blockedReason,
		};
		const result: DownResult = {
			status: finished ? "destroyed" : "needs-human",
			deploymentId,
			destroyed: [],
			progress: [observation, ...interruption],
		};
		if (
			finished ||
			observed.operation?.action !== HostingTransitionAction.RESTORE
		)
			return result;
		const { scope } = await teardownScope(observed.plan, false);
		if (!scope?.firstInstall) return result;
		if (observed.lastObservation?.targetRetired)
			return {
				...result,
				progress: [
					observation,
					{
						type: "resource.BudgetHeld",
						detail: `everything the failed install created is deleted; budget reservation ${observed.reservationId} stays held until its owner settles it against the provider's final bill`,
					},
				],
			};
		return {
			...result,
			unverifiedResources: scope.installed,
			progress: [
				...result.progress,
				...scope.installed.map((resourceId) => ({
					type: "resource.OutcomeUnverified",
					resourceId,
					detail:
						"deletion after the failed install is not confirmed; rerun `hobo down`, and if it still exists then, delete it and its route at the provider",
				})),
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
			await coordinator.propose(plan);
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
				await teardownScope(
					retiring.plan,
					retiring.phase === HostingTransitionPhase.SETTLED,
				);
				const interruption = await continueCleanup(retiring);
				const observed = await resume(priorRetirement.transitionId ?? "");
				return retired(deploymentId, observed, interruption);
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
			let interruption: DownProgress = [];
			if (state.phase !== HostingTransitionPhase.SETTLED) {
				interruption = await continueCleanup(
					await coordinator.cancel(
						input.transitionId ?? "",
						"operator requested hosting teardown",
					),
				);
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
				await teardownScope(approved, false);
				await coordinator.propose(approved);
				const observed = await resume(approved.transitionId);
				return retired(deploymentId, observed);
			}
			return cancelled(deploymentId, state, interruption);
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
