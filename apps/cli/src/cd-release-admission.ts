import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { HoboManifest } from "@hobo/bindles";
import {
	type BuildId,
	type BuildRecord,
	BuildSubject,
	type CampId,
	type DeltaIntent,
	type DeltaLedger,
	type DeployGate,
	type DesiredStateReader,
	type ReasonRecord,
	ReasonRecordSchema,
	type SetId,
	SetOrigin,
	type SetRecord,
	type SetResolver,
} from "@hobo/cd-core";
import {
	admitRelease,
	type ReleaseAdmissionRequest,
	type ResolvedDeploymentSet,
	releasedApplicationNames,
	releaseRefusals,
	releaseRejection,
	vacateRelease,
} from "@hobo/control-plane";
import type { ReleaseRefusal } from "@hobo/policy/deployment-release";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { isApplicationPackage } from "./cd-application.js";
import { type ReleaseStore, releaseUnchecked } from "./release-operations.js";

type DesiredState = DesiredStateReader & DeltaLedger;

const REMOVAL_INTENTS: ReadonlySet<DeltaIntent> = new Set(["down", "depart"]);

function isEmpty({ plan, matches }: ResolvedDeploymentSet): boolean {
	return plan.resources.length === 0 && matches.length === 0;
}

export function openHomeReleases(home: string) {
	let opened: ReturnType<typeof createRuntimeLocalEventStore> | undefined;
	const open = () => {
		opened ??= createRuntimeLocalEventStore({
			dataDir: join(home, "runtime"),
			clock: { now: () => new Date().toISOString() },
		});
		return opened;
	};
	const store: ReleaseStore = {
		read: (...args) => open().read(...args),
		append: (...args) => open().append(...args),
	};
	return {
		store,
		close: () => opened?.close(),
	};
}

function mayBeGated({ value }: HoboManifest): boolean {
	return Object.values(value.resources).some(
		({ image, annotations }) =>
			image !== undefined ||
			annotations?.release !== undefined ||
			annotations?.dependency !== undefined,
	);
}

interface ReleaseCheck {
	readonly campId: string;
	readonly build: BuildRecord | undefined;
	readonly resolved?: ResolvedDeploymentSet;
	readonly current: SetRecord | undefined;
	readonly intent: DeltaIntent;
}

interface ReleaseDecision {
	readonly reasons: readonly ReasonRecord[];
	withdraw(canVacate: () => Promise<boolean>): Promise<void>;
}

const ALLOWED: ReleaseDecision = { reasons: [], withdraw: async () => {} };

export function createCdReleaseAdmission(deps: {
	readonly store: ReleaseStore;
	readonly tenant: string;
	readonly station: string;
	readonly now: () => number;
	readonly desired: () => Pick<
		DesiredStateReader,
		"get" | "current" | "resolved"
	>;
	build(id: BuildId): Promise<BuildRecord | undefined>;
	declaration(build: BuildRecord): Promise<HoboManifest | undefined>;
	onStoreError(error: Error): void;
}) {
	const { store, tenant } = deps;
	const owedVacancies = new Set<string>();
	const deploymentIdOf = (campId: string) => `cd:${deps.station}:${campId}`;
	const report = <T>(error: T) =>
		deps.onStoreError(
			error instanceof Error ? error : new Error(String(error)),
		);

	const refused = (
		campId: string,
		{ remediations }: ReturnType<typeof releaseRejection>,
	): ReleaseDecision => ({
		...ALLOWED,
		reasons: remediations.map(({ code, remediation: message }) =>
			create(ReasonRecordSchema, {
				code,
				message,
				remediation:
					"The release record on this host decides who may deploy this application. An operator reads and changes it with `hobo broker release`. Installs that already run are not affected.",
				subject: campId,
			}),
		),
	});

	async function serves(set: SetRecord | undefined): Promise<boolean> {
		return (
			set !== undefined &&
			set.origin !== SetOrigin.TEARDOWN &&
			set.origin !== SetOrigin.DEPARTURE &&
			(set.origin !== SetOrigin.ROLLBACK ||
				!isEmpty(await deps.desired().resolved(set)))
		);
	}

	async function vacate(campId: string): Promise<void> {
		try {
			await vacateRelease(store, {
				deploymentId: deploymentIdOf(campId),
				tenant,
			});
			owedVacancies.delete(campId);
		} catch (error) {
			owedVacancies.add(campId);
			report(error);
		}
	}

	async function runsGatedBuild(set: SetRecord | undefined): Promise<boolean> {
		if (!set || !(await serves(set))) return false;
		const build = await deps.build(set.buildId as BuildId);
		const bindle = build && (await deps.declaration(build));
		if (!bindle || !mayBeGated(bindle)) return false;
		const refusals = await releaseRefusals(store, {
			bindle,
			deploymentId: deploymentIdOf(set.campId),
			tenant,
			history: [],
			serving: false,
			nowMs: deps.now(),
			providers: async () => [],
		});
		return refusals.length > 0;
	}

	async function vacateReplaced(
		campId: CampId,
		before: SetRecord | undefined,
	): Promise<void> {
		try {
			if (
				(await runsGatedBuild(before)) &&
				!(await runsGatedBuild(await deps.desired().current(campId)))
			)
				await vacate(campId);
		} catch (error) {
			owedVacancies.add(campId);
			report(error);
		}
	}

	async function settleVacancies(): Promise<void> {
		for (const campId of owedVacancies)
			try {
				if (
					await runsGatedBuild(await deps.desired().current(campId as CampId))
				)
					owedVacancies.delete(campId);
				else await vacate(campId);
			} catch (error) {
				report(error);
			}
	}

	async function keepsInstall({
		build,
		current,
		intent,
	}: ReleaseCheck): Promise<boolean> {
		if (intent === "failover") return true;
		if (current?.buildId === build?.buildId && (await serves(current)))
			return true;
		if (intent !== "rollback" || !current?.predecessorSetId) return false;
		const previous = await deps
			.desired()
			.get(current.predecessorSetId as SetId);
		return previous?.buildId === build?.buildId && (await serves(previous));
	}

	async function judge(
		check: ReleaseCheck,
		decide: (request: ReleaseAdmissionRequest) => Promise<{
			readonly refusals: readonly ReleaseRefusal[];
			withdraw?: ReleaseDecision["withdraw"];
		}>,
	): Promise<ReleaseDecision> {
		const { campId, build, resolved, current } = check;
		if (build?.manifest?.subject === BuildSubject.RAIL) return ALLOWED;
		await settleVacancies();
		const bindle = build && (await deps.declaration(build));
		const packaged =
			build?.manifest && isApplicationPackage(build.manifest)
				? build.manifest.bindle
				: undefined;
		if (!bindle || packaged !== undefined) {
			const released = await releasedApplicationNames(store);
			return released.length > 0 &&
				(packaged === undefined || released.includes(packaged))
				? refused(campId, releaseUnchecked(campId, "declaration-missing"))
				: ALLOWED;
		}
		if (!mayBeGated(bindle)) return ALLOWED;
		const { refusals, withdraw } = await decide({
			bindle,
			deploymentId: deploymentIdOf(campId),
			tenant,
			history: [],
			serving: await serves(current),
			nowMs: deps.now(),
			providers: async () => [
				...new Set(resolved?.matches.map(({ providerId }) => providerId)),
			],
		});
		if (refusals.length > 0)
			return refused(campId, releaseRejection(campId, refusals));
		return withdraw ? { reasons: [], withdraw } : ALLOWED;
	}

	async function decided(
		check: ReleaseCheck,
		decide: Parameters<typeof judge>[1],
	): Promise<ReleaseDecision> {
		const keeping = await keepsInstall(check);
		try {
			const decision = await judge(check, decide);
			return keeping && decision.reasons.length > 0 ? ALLOWED : decision;
		} catch (error) {
			report(error);
			if (keeping) return ALLOWED;
			if (check.intent === "rollback") throw error;
			return refused(
				check.campId,
				releaseUnchecked(check.campId, "check-failed"),
			);
		}
	}

	const preview = async (check: ReleaseCheck) =>
		(
			await decided(check, async (request) => ({
				refusals: await releaseRefusals(store, request),
			}))
		).reasons;

	return {
		resolver(resolver: SetResolver): SetResolver {
			return {
				...resolver,
				async resolve(input, ctx) {
					const outcome = await resolver.resolve(input, ctx);
					if (outcome.ok || REMOVAL_INTENTS.has(input.intent)) return outcome;
					const reasons = await preview({
						campId: input.campId,
						build: input.build,
						current: input.base,
						intent: input.intent,
					});
					return { ok: false, reasons: [...reasons, ...outcome.reasons] };
				},
			};
		},

		gate(gate: DeployGate): DeployGate {
			return {
				async evaluate(input, ctx) {
					const verdict = await gate.evaluate(input, ctx);
					if (
						verdict.effect === "deny" ||
						REMOVAL_INTENTS.has(input.intent) ||
						isEmpty(input.resolved)
					)
						return verdict;
					const reasons = await preview({
						campId: input.delta.campId,
						build: input.build,
						resolved: input.resolved,
						current: input.current,
						intent: input.intent,
					});
					return reasons.length === 0
						? verdict
						: {
								...verdict,
								effect: "deny",
								reasons: [...verdict.reasons, ...reasons],
							};
				},
			};
		},

		desired(desired: DesiredState): DesiredState {
			return {
				...desired,
				async apply(input, ctx) {
					const { origin, resolved } = input;
					const { campId } = resolved;
					if (
						origin === SetOrigin.TEARDOWN ||
						origin === SetOrigin.DEPARTURE ||
						isEmpty(resolved)
					) {
						const removed = await desired.apply(input, ctx);
						if (removed.ok) await vacate(campId);
						return removed;
					}
					const delta = await desired.get(input.deltaId);
					const camp = campId as CampId;
					const current = await desired.current(camp);
					const { reasons, withdraw } = await decided(
						{
							campId,
							build: delta && (await deps.build(delta.buildId as BuildId)),
							resolved,
							current,
							intent:
								origin === SetOrigin.ROLLBACK
									? "rollback"
									: origin === SetOrigin.FAILOVER
										? "failover"
										: "promote",
						},
						(request) => admitRelease(store, request),
					);
					if (reasons.length > 0) {
						if (!(await serves(current))) await vacate(campId);
						return { ok: false, reasons };
					}
					const giveBack = async () => {
						try {
							await withdraw(
								async () =>
									(await desired.current(camp))?.setId === current?.setId,
							);
						} catch (error) {
							owedVacancies.add(campId);
							report(error);
						}
					};
					try {
						const applied = await desired.apply(input, ctx);
						if (!applied.ok) await giveBack();
						else await vacateReplaced(camp, current);
						return applied;
					} catch (error) {
						await giveBack();
						throw error;
					}
				},
			};
		},
	};
}
