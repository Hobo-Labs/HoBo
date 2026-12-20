import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type CampId,
	CampManagement,
	type CampReconciler,
	type CampTopology,
	CD_DEFAULTS,
	type CdContext,
	type RealizeInput,
	type ReconcilerLease,
	type ReconcilerTransport,
	SetOrigin,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { planIdentity, releaseTargetId } from "@hobo/cd-core/promotion";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { providerManagedConnectivity } from "@hobo/yards";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
	type ApplicationBundle,
	validateApplication,
} from "./cd-application.js";
import { applicationGrants } from "./cd-application-target.js";
import type { MachineAgentHost } from "./cd-machine-agent.js";
import { readProductionFile } from "./cd-production-authority.js";
import {
	resolveYardBinding,
	yardConfigurationDigest,
} from "./cd-yard-release.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { isJsonObject } from "./json.js";

export function machineProjectionDigest(
	releaseId: string,
	memberKey: string,
	reconcilerId: string,
	files: readonly { path: string; digest: string; size: number }[],
) {
	return planIdentity([releaseId, memberKey, reconcilerId, files]);
}

function unavailable(): never {
	throw new Error("Enrolled machine grant unavailable.");
}

const digest = (value: string) => parseDigest(value) ?? unavailable();

function assignments(
	content: string,
	tenant: string,
	reconcilerId: string,
	ids: readonly CampId[],
) {
	const configured = applicationGrants(content, tenant).filter((row) =>
		ids.some((id) => row.camp === id),
	);
	if (!configured.some((row) => row.enrollment)) return;
	const [first] = configured;
	if (
		ids.length !== 1 ||
		!first ||
		first.delivery.type !== "machine" ||
		first.delivery.service
	)
		return unavailable();
	const seen = new Set<string>();
	for (const { enrollment, bindle, delivery, allowed } of configured) {
		if (
			!enrollment ||
			enrollment.reconcilerId !== reconcilerId ||
			enrollment.targetId !== first.enrollment?.targetId ||
			bindle !== first.bindle ||
			!isDeepStrictEqual(delivery, first.delivery) ||
			!allowed.includes(enrollment.yardBinding.freight) ||
			seen.has(enrollment.yardBinding.freight)
		)
			return unavailable();
		seen.add(enrollment.yardBinding.freight);
	}
	return configured;
}

export async function machineEnrollment(
	file: string,
	tenant: string,
	reconcilerId: string,
	ids: readonly CampId[],
	camps: readonly CampTopology[],
	routes: ReadonlyMap<string, YardRoute> | undefined,
) {
	if (
		!ids.some((id) => {
			const registered = routes?.get(id);
			return (
				registered?.yard.providerId === APPLICATION_PROVIDER &&
				registered.deliveries.some((d) => d.productId === APPLICATION_PORT)
			);
		})
	)
		return;
	const content = await readProductionFile(file);
	const first = assignments(
		content.toString("utf8"),
		tenant,
		reconcilerId,
		ids,
	)?.[0];
	if (!first) return;
	if (first.delivery.type !== "machine") return unavailable();
	const id = ids[0] ?? unavailable();
	const camp = camps.find((c) => c.campId === id) ?? unavailable();
	const route = routes?.get(id) ?? unavailable();
	const { yard } = route;
	const delivery = route.deliveries.find(
		(d) => d.productId === APPLICATION_PORT,
	);
	if (
		camp.management !== CampManagement.MANAGED ||
		camp.provider !== APPLICATION_PROVIDER ||
		camp.yardId !== yard.name ||
		yard.providerId !== APPLICATION_PROVIDER ||
		route.traffic ||
		route.selection ||
		!delivery?.projectionDigest ||
		!delivery.kinds.includes("static")
	)
		return unavailable();
	const rows = yard.bindings.filter(
		(row) =>
			row.productId === APPLICATION_PORT &&
			(!delivery.bindingKey || yardBindingRowKey(row) === delivery.bindingKey),
	);
	const row = rows[0];
	if (
		rows.length !== 1 ||
		!row ||
		row.connectivityId !== providerManagedConnectivity(camp.provider)
	)
		return unavailable();
	return {
		file,
		tenant,
		reconcilerId,
		camp,
		route,
		binding: row,
		root: first.delivery.root,
		bindle: first.bindle,
	};
}
export type Enrollment = NonNullable<
	Awaited<ReturnType<typeof machineEnrollment>>
>;

export function approvedInstallation(
	enrollment: Enrollment,
	content: string,
	freightId: string,
) {
	const { tenant, camp, route, binding, reconcilerId } = enrollment;
	const { campId } = camp;
	const grant =
		assignments(content, tenant, reconcilerId, [campId])?.find(
			(row) => row.enrollment?.yardBinding.freight === freightId,
		) ?? unavailable();
	const { delivery, bindle } = grant;
	const local = grant.enrollment ?? unavailable();
	const { yardBinding: pin, files, memberKey, reconcilerId: member } = local;
	const spec = validateApplication(local.spec);
	const releaseId = digest(local.releaseId);
	const freight = digest(freightId);
	const projection = machineProjectionDigest(
		releaseId,
		memberKey,
		member,
		files,
	);
	const targetId = releaseTargetId({
		app: bindle,
		campId,
		provider: "yard",
		account: camp.stationId,
		project: route.junction,
		resourceId: camp.yardId,
		environment: camp.envType === "production" ? "production" : "candidate",
	});
	if (
		delivery.type !== "machine" ||
		delivery.root !== enrollment.root ||
		bindle !== enrollment.bindle ||
		delivery.service ||
		local.targetId !== targetId ||
		member !== reconcilerId ||
		pin.station !== camp.stationId ||
		pin.junction !== route.junction ||
		pin.yard !== camp.yardId ||
		pin.binding !== yardBindingRowKey(binding) ||
		pin.configurationDigest !==
			yardConfigurationDigest(route.yard, binding, projection) ||
		pin.freight !== freight ||
		spec.bindle !== bindle ||
		pin.service !== bindle ||
		spec.files.length !== files.length ||
		files.some(
			(f, i) => spec.files[i] !== f.path || (spec.entry === f.path && !f.size),
		) ||
		files.reduce((sum, f) => sum + f.size, 0) > 256 * 1024 * 1024
	)
		return unavailable();

	return {
		pin,
		projection,
		spec,
		files,
		delivery,
		targetId,
		freight,
		releaseId,
	};
}

function selection(
	input: RealizeInput,
	enrollment: Enrollment,
	content: string,
) {
	const { tenant, camp, route } = enrollment;
	const { desired, resolved, reconcilerId, campId } = input;

	const {
		pin,
		projection,
		spec,
		files,
		delivery,
		targetId,
		freight,
		releaseId,
	} = approvedInstallation(enrollment, content, desired.freightId);
	const { bindle } = spec;
	const row = resolved.plan.resources[0];
	const params = row?.realizationParameters;
	const source = params?.yardSource;
	if (
		!row ||
		!params ||
		(desired.origin !== SetOrigin.PROMOTION &&
			desired.origin !== SetOrigin.ROLLBACK) ||
		resolved.plan.resources.length !== 1 ||
		!isDeepStrictEqual(resolved.plan.dependencyOrder, ["application"]) ||
		row.name !== "application" ||
		row.deps.length ||
		row.provider !== APPLICATION_PROVIDER ||
		row.productId !== APPLICATION_PORT ||
		Object.keys(params).some(
			(name) => name !== "yardBinding" && name !== "yardSource",
		) ||
		!isDeepStrictEqual(params.yardBinding, pin) ||
		(source !== undefined &&
			(!isJsonObject(source) ||
				!route.members.some(
					(yard) =>
						yard.name === source.yard &&
						yard.providerId === source.provider &&
						yard.camps.some((item) => item.id === source.camp),
				) ||
				source.station !== pin.station ||
				source.junction !== pin.junction ||
				source.service !== bindle ||
				source.freight !== freight ||
				source.artifactDigest !== pin.artifactDigest)) ||
		desired.tenant !== tenant ||
		resolved.tenant !== tenant ||
		campId !== camp.campId ||
		desired.campId !== campId ||
		resolved.campId !== campId ||
		!desired.setId ||
		!desired.gateDecisionId ||
		desired.planHash !== resolved.planHash ||
		desired.contentHash !== resolved.contentHash ||
		desired.environment !== camp.envType ||
		resolved.environment !== camp.envType ||
		reconcilerId !== enrollment.reconcilerId
	)
		return unavailable();
	return {
		pin,
		projection,
		assignment: {
			tenant,
			targetId,
			reconcilerId,
			freight,
			spec,
			target: delivery,
			selection: {
				campId,
				setId: desired.setId,
				releaseId,
				files: files.map((f) => ({ ...f, digest: digest(f.digest) })),
			},
		},
	};
}

export async function verifyMachineBinding(
	enrollment: Enrollment,
	{
		pin,
		projection,
	}: Pick<ReturnType<typeof approvedInstallation>, "pin" | "projection">,
	app: ApplicationBundle,
	now: number,
) {
	const { camp, route, tenant } = enrollment;
	const registered = await resolveYardBinding(
		{
			type: "yard",
			station: camp.stationId,
			junction: route.junction,
			yard: camp.yardId,
			productId: APPLICATION_PORT,
		},
		route,
		camp.stationId,
		app,
		pin.freight,
		tenant,
		camp.campId,
		now,
	);
	if (
		registered.projectionDigest !== projection ||
		!isDeepStrictEqual(registered.pin, pin)
	)
		return unavailable();
}

export function bindMachineEnrollment(
	enrollment: Enrollment,
	remote: ReconcilerTransport,
) {
	const { file, tenant, camp } = enrollment;
	const reviews = new WeakMap<
		RealizeInput,
		ReturnType<typeof selection> & { digest: string }
	>();
	let held: ReconcilerLease | undefined;
	const transport: ReconcilerTransport = {
		...remote,
		async claim(request) {
			if (
				request.campId !== camp.campId ||
				held ||
				request.reconcilerId !== enrollment.reconcilerId ||
				request.holderId !== `agent:${request.reconcilerId}`
			)
				return unavailable();
			const result = await remote.claim(request);
			if (result.ok) held = result.value;
			return result;
		},
		async renew(lease) {
			if (
				!held ||
				lease.fence !== held.fence ||
				lease.campId !== held.campId ||
				lease.reconcilerId !== held.reconcilerId ||
				lease.holderId !== held.holderId
			)
				return unavailable();
			const result = await remote.renew(held);
			held = result.ok ? result.value : undefined;
			return result;
		},
		async release(lease) {
			const current = held;
			held = undefined;
			await remote.release(current ?? lease);
		},
	};
	const host: MachineAgentHost = {
		async review(input, ctx) {
			if (
				ctx.tenant !== tenant ||
				ctx.principal.kind !== "agent" ||
				ctx.principal.id !== input.reconcilerId ||
				input.signal.aborted
			)
				return;
			const content = await readProductionFile(file);
			const review = selection(input, enrollment, content.toString("utf8"));
			reviews.set(input, { ...review, digest: sha256Digest(content) });
			return review.assignment;
		},
		async holds(assignment, input, ctx) {
			if (
				!held ||
				input.signal.aborted ||
				held.expiresAtMs <= ctx.now() ||
				held.campId !== input.campId ||
				held.reconcilerId !== input.reconcilerId ||
				held.fence !== input.fence ||
				held.holderId !== `agent:${input.reconcilerId}`
			)
				return false;
			const current = reviews.get(input);
			if (
				!current ||
				!isDeepStrictEqual(assignment, current.assignment) ||
				sha256Digest(await readProductionFile(file)) !== current.digest
			)
				return false;
			const result = await transport.renew(held);
			return (
				result.ok &&
				result.value.fence === input.fence &&
				result.value.expiresAtMs > ctx.now()
			);
		},
		async verifyApplication(app, input, ctx) {
			const review = reviews.get(input) ?? unavailable();
			await verifyMachineBinding(enrollment, review, app, ctx.now());
		},
		async serviceAllowed() {
			return false;
		},
		async approvedRecovery() {
			return;
		},
	};
	return { transport, host };
}

export async function runMachineMember(
	reconciler: CampReconciler,
	enrollment: Enrollment,
	now: () => number,
	signal: AbortSignal,
) {
	const ctx: CdContext = {
		tenant: enrollment.tenant,
		principal: { kind: "agent", id: reconciler.reconcilerId },
		now,
	};
	while (!signal.aborted) {
		await reconciler.reconcileOnce(enrollment.camp.campId, {
			...ctx,
			signal: AbortSignal.any([
				signal,
				AbortSignal.timeout(3 * CD_DEFAULTS.leaseTtlMs),
			]),
		});
		if (!signal.aborted)
			await pause(CD_DEFAULTS.serviceTickMs, undefined, { signal }).catch(
				(e) => {
					if (!signal.aborted) throw e;
				},
			);
	}
}
