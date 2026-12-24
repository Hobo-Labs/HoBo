import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type BuildId,
	CampManagement,
	type CampTopology,
	type CdContext,
	type CredentialResolver,
	type RealizeInput,
	type Realizer,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
} from "@hobo/cd-core";
import { buildIdentity } from "@hobo/cd-core/builds";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import type { HttpTransport } from "@hobo-labs/core";
import { z } from "zod";
import { parseMachineEnrollment } from "./_generated/cue/controller/parse.js";
import type {
	AppleBuildBindings,
	AppleBuildTarget,
} from "./cd-apple-build-adoption.js";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
	readApplication,
} from "./cd-application.js";
import {
	ApplicationDrift,
	driftObservations,
	HostUnanswered,
	hostContact,
	type ResourceDrift,
} from "./cd-application-drift.js";
import { applicationServices } from "./cd-application-services.js";
import { hostedTarget, publishHosted } from "./cd-hosted-application.js";
import {
	installMachine,
	type MachineRelease,
	machineTarget,
	type RecoveryDecision,
	systemServices,
} from "./cd-machine.js";
import { distributionTarget, publishNative } from "./cd-native.js";
import type { bindNativeTarget } from "./cd-native-release-bindings.js";
import type { PlayBindings } from "./cd-play-version-adoption.js";
import type { DesktopFeedTrust } from "./cd-release-feed.js";
import {
	prepareYardRelease,
	publishToYard,
	replaceableUnsent,
	validSet,
	yardTarget,
} from "./cd-yard-release.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { checkYardCapacity } from "./cd-yard-selection.js";
import { restoreYardTraffic } from "./cd-yard-traffic.js";
import { hasYardValidation, yardTrail } from "./cd-yard-trail.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { isJsonString, parseJsonValue } from "./json.js";

const grants = z.array(
	z.strictObject({
		tenant: z.string().min(1),
		camp: z.string().min(1),
		bindle: z.string().min(1),
		enrollment: z.json().transform(parseMachineEnrollment).optional(),
		allowed: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/u)),
		delivery: z.union([
			machineTarget,
			hostedTarget,
			distributionTarget,
			yardTarget,
		]),
	}),
);
const destinations = grants.min(1);

export async function applicationGrant(
	file: string,
	tenant: string,
	campId: string,
	buildId: string,
) {
	if (!isAbsolute(file))
		throw new Error("Application grants require an absolute path.");
	const grant = parseApplicationGrant(
		await readFile(file, "utf8"),
		tenant,
		campId,
		buildId,
	);
	if (grant.enrollment)
		throw new Error("An enrolled machine requires its agent.");
	return grant;
}

export function applicationGrants(content: string, tenant: string) {
	return destinations
		.parse(parseJsonValue(content))
		.filter((row) => row.tenant === tenant);
}

export function parseApplicationGrant(
	content: string,
	tenant: string,
	campId: string,
	buildId: string,
) {
	const targets = applicationGrants(content, tenant).filter(
		(d) => d.camp === campId,
	);
	const [target] = targets;
	if (!target || targets.length !== 1 || !target.allowed.includes(buildId))
		throw new Error("Missing unique application grant.");
	return target;
}

async function applicationTarget(file: string, tenant: string, campId: string) {
	if (!isAbsolute(file))
		throw new Error("Application grants require an absolute path.");
	const [target, duplicate] = applicationGrants(
		await readFile(file, "utf8"),
		tenant,
	).filter((row) => row.camp === campId);
	if (!target || duplicate)
		throw new Error("Missing unique application grant.");
	if (target.enrollment)
		throw new Error("An enrolled machine requires its agent.");
	return target;
}

export async function applicationRecovery(
	file: string,
	tenant: string,
	campId: string,
	buildId: string,
): Promise<RecoveryDecision> {
	try {
		const [grant, duplicate] = grants
			.parse(parseJsonValue(await readFile(file, "utf8")))
			.filter((row) => row.tenant === tenant && row.camp === campId);
		if (duplicate) return "pending";
		return grant?.allowed.includes(buildId) ? "approved" : "revoked";
	} catch {
		return "pending";
	}
}

type Destination = z.infer<typeof destinations>[number];
export type PlayContext = (
	input: RealizeInput,
	ctx: CdContext,
) => Promise<Omit<PlayBindings, "ctx" | "mutationJournal">>;
type ApplicationObservation = Readonly<{
	kind: string;
	resource: string;
	physicalId: string;
	healthy: boolean;
	driftKind?: string;
}>;
type Host = Readonly<{
	nativeTarget?: ReturnType<typeof bindNativeTarget>;
	appleContext?: (
		target: AppleBuildTarget,
		release: MachineRelease,
		ctx: CdContext,
		input: RealizeInput,
	) => Promise<AppleBuildBindings>;
	file: string;
	station: string;
	routes: ReadonlyMap<string, YardRoute> | undefined;
	authorize?: (camp: string, build: string, plan: string) => Promise<void>;
	desktopTrust?: DesktopFeedTrust;
	scope: ComposedContinuousDelivery["scope"];
	credentials: CredentialResolver;
	http: HttpTransport;
	id: (value: string) => BuildId;
	playContext?: PlayContext | undefined;
}>;
type ContactedHost = Host & ReturnType<typeof hostContact>;

async function refuseDrift(
	operations: readonly Readonly<{
		prepared: Awaited<ReturnType<typeof prepareYardRelease>>;
	}>[],
) {
	const drifted: ResourceDrift[] = [];
	for (const { prepared } of operations)
		await publishToYard({
			...prepared,
			release: { ...prepared.release, write: false },
		}).catch((error) => {
			if (error instanceof ApplicationDrift) drifted.push(...error.resources);
		});
	if (drifted.length > 0) throw new ApplicationDrift(drifted);
}

async function deliver(
	target: Destination,
	release: MachineRelease,
	host: ContactedHost,
	ctx: CdContext,
	input: RealizeInput,
	camp: CampTopology,
) {
	const route = host.routes?.get(input.campId);
	if (Boolean(route) !== (target.delivery.type === "yard"))
		throw new Error("Unbound application route.");
	if (target.delivery.type === "machine")
		return installMachine(target.delivery, release, systemServices, {
			current: async () => true,
			restore: (build) =>
				applicationRecovery(host.file, ctx.tenant, input.campId, build),
		});
	const destination = target.delivery;
	if (release.write && distributionTarget.safeParse(destination).success) {
		if (!host.nativeTarget || camp.envType !== "candidate")
			throw new Error("A reviewed native release plan is required.");
		if (
			destination.type === "desktop-feed" ||
			destination.type === "desktop-update" ||
			destination.type === "testflight-build"
		)
			return host.nativeTarget(destination, input, ctx);
		if (destination.type === "google-play" && destination.review) {
			const { review, ...base } = destination;
			return host.nativeTarget({ ...base, ...review }, input, ctx);
		}
		throw new Error("Unsupported native distribution target.");
	}
	const play =
		target.delivery.type === "google-play" && target.delivery.review
			? await host.playContext?.(input, ctx)
			: undefined;
	const binding = {
		...(host.desktopTrust?.tenant === ctx.tenant
			? { desktopTrust: host.desktopTrust }
			: undefined),
		camp: input.campId,
		environment: camp.envType,
		http: host.http,
		credentials: host.credentials,
		mutationJournal: createDurableHostingMutationJournal({
			store: host.scope.base.store,
			tenantId: ctx.tenant,
			actor: ctx.principal,
			fenceToken: input.fence,
			nowMs: ctx.now,
		}),
		play: play ? { ...play, ctx } : undefined,
	};
	if (target.delivery.type === "yard") {
		if (!route) throw new Error("Missing configured Yard.");
		const authorize = host.authorize;
		const check = authorize
			? () =>
					authorize(input.campId, input.desired.buildId, input.desired.planHash)
			: undefined;
		await check?.();
		const services = applicationServices(release.app);
		const { resources, dependencyOrder } = input.resolved.plan;
		if (
			services.length !== resources.length ||
			services.length !== dependencyOrder.length ||
			(target.delivery.products &&
				target.delivery.products.length !== services.length)
		)
			throw new Error("Incomplete Bindle plan.");
		const operations = [];
		for (const [i, app] of services.entries()) {
			const name = app.resource ?? "application";
			const resource = resources.find((r) => r.name === name);
			if (
				!resource ||
				dependencyOrder[i] !== name ||
				JSON.stringify(resource.deps) !==
					JSON.stringify(app.spec.dependsOn ?? [])
			)
				throw new Error("Service graph differs from the approved plan.");
			const prepared = await prepareYardRelease(
				target.delivery,
				{ ...release, app },
				{
					route,
					camp,
					input,
					tenant: ctx.tenant,
					station: host.station,
					http: host.http,
					credentials: host.credentials,
					ask: host.ask,
					now: ctx.now,
					journal: binding.mutationJournal,
					...(check && { authorize: check }),
					async predecessor(setId) {
						const set = validSet(setId)
							? await host.scope.desired.get(setId)
							: undefined;
						if (set?.campId !== input.campId || set.tenant !== ctx.tenant)
							throw new Error("Unrecognized previous application.");
						const { plan } = await host.scope.desired.resolved(set);
						if (!replaceableUnsent(plan.resources))
							throw new Error("Unrecognized previous application.");
						return set.predecessorSetId;
					},
					hasValidation: (id) =>
						hasYardValidation(host.scope.base, input.desired, id, name),
					startTrail: (pin) =>
						yardTrail(host.scope.base, host.scope.desired, ctx, input, pin),
				},
			);
			operations.push({ name, prepared });
		}
		checkYardCapacity(operations.map(({ prepared }) => prepared.pin));
		const observed = [];
		const identities = new Set<string>();
		if (release.write) await refuseDrift(operations);
		let outcome: "pending" | Error | undefined;
		const drifted: ResourceDrift[] = [];
		for (const { name, prepared } of operations) {
			let physicalId: string | undefined;
			try {
				physicalId = await publishToYard(prepared);
			} catch (error) {
				if (release.write || !(error instanceof Error)) throw error;
				if (error instanceof ApplicationDrift) drifted.push(...error.resources);
				else outcome ??= error;
				continue;
			}
			if (!physicalId) {
				if (release.write) return;
				outcome ??= "pending";
				continue;
			}
			const identity = JSON.stringify([prepared.pin.provider, physicalId]);
			if (identities.has(identity))
				throw new Error("Two services claim the same target.");
			identities.add(identity);
			observed.push({
				resource: name,
				physicalId,
				healthy: true,
				kind: "application",
			});
		}
		if (drifted.length > 0) throw new ApplicationDrift(drifted);
		if (outcome instanceof Error) throw outcome;
		if (outcome) return;
		if (route.traffic) await check?.();
		if (camp.management === CampManagement.MANAGED)
			await restoreYardTraffic(
				host.scope,
				route,
				input.desired,
				ctx,
				input.signal,
				release.write,
				check,
			);
		return observed;
	}
	if (target.delivery.type === "testflight-build") {
		if (!host.appleContext)
			throw new Error("Missing TestFlight release authority.");
		const appleBuild = await host.appleContext(
			target.delivery.selection,
			release,
			ctx,
			input,
		);
		return publishNative(target.delivery, release, {
			...binding,
			appleBuild: { ...appleBuild, tenant: ctx.tenant, now: ctx.now },
		});
	}
	if (
		target.delivery.type === "testflight" ||
		target.delivery.type === "google-play" ||
		target.delivery.type === "desktop-update" ||
		target.delivery.type === "desktop-feed"
	)
		return publishNative(target.delivery, release, binding);
	return publishHosted(target.delivery, release, binding);
}

export function applicationRealizer(host: Host, fallback?: Realizer): Realizer {
	const { scope } = host;
	async function pass(
		input: RealizeInput,
		ctx: CdContext,
		action: "observe" | "converge",
	) {
		const { campId, desired, signal } = input;
		const response = (
			status: ReconcileStatus,
			observations: readonly ApplicationObservation[] = [
				{
					kind: "application",
					resource: "application",
					physicalId: desired.buildId,
					healthy: true,
				},
			],
		) =>
			create(ReconcileObservationRecordSchema, {
				campId,
				setId: desired.setId,
				reconcilerId: input.reconcilerId,
				fenceToken: String(input.fence),
				observedAt: new Date(ctx.now()).toISOString(),
				status,
				resources:
					status === ReconcileStatus.CONVERGED ||
					observations.some(({ driftKind }) => driftKind !== undefined)
						? [...observations]
						: [],
				reasons:
					status === ReconcileStatus.BLOCKED
						? [
								{
									code: "catalog-binding-invalid",
									message:
										"Application target, release verification or activation failed.",
									remediation:
										"Check the private application binding, retained bytes and target health.",
								},
							]
						: [],
			});
		const blocked = () => response(ReconcileStatus.BLOCKED);
		const contact = hostContact(host);
		try {
			const camp = await scope.topology.camp(campId);
			if (
				!camp ||
				ctx.tenant !== scope.base.tenant ||
				input.resolved.tenant !== ctx.tenant ||
				desired.campId !== campId ||
				input.resolved.campId !== campId
			)
				return blocked();
			if (camp.provider !== APPLICATION_PROVIDER && !host.routes?.has(campId)) {
				if (
					!fallback ||
					input.resolved.plan.resources.some(
						(resource) =>
							resource.realizationParameters?.yardBinding !== undefined ||
							resource.provider === APPLICATION_PROVIDER ||
							resource.productId === APPLICATION_PORT,
					)
				)
					return blocked();
				return fallback[action](input, ctx);
			}
			const { resources } = input.resolved.plan;
			if (host.routes?.has(campId)) {
				if (
					!resources.length ||
					resources.some((r) => !r.realizationParameters?.yardBinding)
				)
					return blocked();
			} else {
				const [single] = resources;
				if (
					resources.length !== 1 ||
					single?.name !== "application" ||
					(single.productId !== undefined &&
						single.productId !== APPLICATION_PORT) ||
					single.provider !== APPLICATION_PROVIDER
				)
					return blocked();
			}
			const target = await applicationTarget(host.file, ctx.tenant, campId);
			const approved = target.allowed.includes(desired.buildId);
			if (!approved && target.delivery.type !== "machine") return blocked();
			const id = host.id(desired.buildId);
			const record = await scope.build.get(id);
			if (
				!record?.manifest ||
				record.manifest.bindle !== target.bindle ||
				buildIdentity(record.manifest).buildId !== id ||
				!(await scope.build.isUsable(id))
			)
				return blocked();
			const app = await readApplication(record.manifest, scope.artifacts);
			if (
				(app.spec.services || app.spec.requirement || app.spec.migrationId) &&
				target.delivery.type !== "yard"
			)
				return blocked();
			signal.throwIfAborted();
			const release = {
				app,
				owner: JSON.stringify([ctx.tenant, campId, target.bindle]),
				build: id,
				fence: input.fence,
				signal,
				write:
					action === "converge" && camp.management === CampManagement.MANAGED,
				approved,
			};
			const installedOnly =
				target.delivery.type === "machine" && !target.delivery.service;
			const run = () =>
				deliver(target, release, { ...host, ...contact }, ctx, input, camp);
			const ready = await (target.delivery.type === "yard"
				? run()
				: contact.ask(run, false));
			return response(
				ready ? ReconcileStatus.CONVERGED : ReconcileStatus.CONVERGING,
				Array.isArray(ready)
					? ready
					: [
							{
								kind: installedOnly ? "installed" : "application",
								resource: "application",
								physicalId: isJsonString(ready) ? ready : desired.buildId,
								healthy: !installedOnly,
							},
						],
			);
		} catch (error) {
			if (error instanceof ApplicationDrift)
				return response(
					ReconcileStatus.BLOCKED,
					driftObservations(error, "application"),
				);
			if (action === "observe" && error instanceof HostUnanswered) throw error;
			return blocked();
		}
	}
	return {
		converge: (input, ctx) => pass(input, ctx, "converge"),
		observe: (input, ctx) => pass(input, ctx, "observe"),
	};
}
