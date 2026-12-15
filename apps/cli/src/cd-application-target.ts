import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	CampManagement,
	type CampTopology,
	type CdContext,
	type CredentialResolver,
	type FreightId,
	type RealizeInput,
	type Realizer,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
} from "@hobo/cd-core";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import { freightIdentity } from "@hobo/cd-core/freight";
import type { HttpTransport } from "@hobo-labs/core";
import { z } from "zod";
import { APPLICATION_PORT, readApplication } from "./cd-application.js";
import { hostedTarget, publishHosted } from "./cd-hosted-application.js";
import {
	installMachine,
	type MachineRelease,
	machineTarget,
} from "./cd-machine.js";
import { distributionTarget, publishNative } from "./cd-native.js";
import { publishToYard, yardTarget } from "./cd-yard-release.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { hasYardValidation, yardTrail } from "./cd-yard-trail.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { isJsonString, parseJsonValue } from "./json.js";

export const APPLICATION_PROVIDER = "hobo-application";
const destinations = z
	.array(
		z.strictObject({
			tenant: z.string().min(1),
			camp: z.string().min(1),
			bindle: z.string().min(1),
			allowed: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/u)).min(1),
			delivery: z.union([
				machineTarget,
				hostedTarget,
				distributionTarget,
				yardTarget,
			]),
		}),
	)
	.min(1);
export async function applicationGrant(
	file: string,
	tenant: string,
	campId: string,
	freightId: string,
) {
	if (!isAbsolute(file))
		throw new Error("Application grants require an absolute path.");
	const targets = destinations
		.parse(parseJsonValue(await readFile(file, "utf8")))
		.filter((d) => d.camp === campId && d.tenant === tenant);
	const [target] = targets;
	if (!target || targets.length !== 1 || !target.allowed.includes(freightId))
		throw new Error("Missing unique application grant.");
	return target;
}
type Destination = z.infer<typeof destinations>[number];
type Host = Readonly<{
	file: string;
	station: string;
	routes: ReadonlyMap<string, YardRoute> | undefined;
	scope: ComposedContinuousDelivery["scope"];
	credentials: CredentialResolver;
	http: HttpTransport;
	id: (value: string) => FreightId;
}>;

async function deliver(
	target: Destination,
	release: MachineRelease,
	host: Host,
	ctx: CdContext,
	input: RealizeInput,
	camp: CampTopology,
) {
	const route = host.routes?.get(input.campId);
	if (Boolean(route) !== (target.delivery.type === "yard"))
		throw new Error("Unbound application route.");
	if (target.delivery.type === "machine")
		return installMachine(target.delivery, release);
	const binding = {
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
	};
	if (target.delivery.type === "yard") {
		if (!route) throw new Error("Missing configured Yard.");
		return publishToYard(target.delivery, release, {
			route,
			camp,
			input,
			tenant: ctx.tenant,
			station: host.station,
			http: host.http,
			credentials: host.credentials,
			journal: binding.mutationJournal,
			hasValidation: (id) =>
				hasYardValidation(host.scope.base, input.desired, id),
			startTrail: (pin) =>
				yardTrail(host.scope.base, host.scope.desired, ctx, input, pin),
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
			physicalId = desired.freightId,
		) =>
			create(ReconcileObservationRecordSchema, {
				campId,
				setId: desired.setId,
				reconcilerId: input.reconcilerId,
				fenceToken: String(input.fence),
				observedAt: new Date(ctx.now()).toISOString(),
				status,
				resources:
					status === ReconcileStatus.CONVERGED
						? [
								{
									kind: "application",
									resource: "application",
									physicalId,
									healthy: true,
								},
							]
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
			if (
				input.resolved.plan.resources.length !== 1 ||
				input.resolved.plan.resources[0]?.name !== "application" ||
				(host.routes?.has(campId)
					? !input.resolved.plan.resources[0]?.realizationParameters
							?.yardBinding
					: (input.resolved.plan.resources[0]?.productId !== undefined &&
							input.resolved.plan.resources[0].productId !==
								APPLICATION_PORT) ||
						input.resolved.plan.resources[0]?.provider !== APPLICATION_PROVIDER)
			)
				return blocked();
			const target = await applicationGrant(
				host.file,
				ctx.tenant,
				campId,
				desired.freightId,
			);
			const id = host.id(desired.freightId);
			const record = await scope.freight.get(id);
			if (
				!record?.manifest ||
				record.manifest.bindle !== target.bindle ||
				freightIdentity(record.manifest).freightId !== id ||
				!(await scope.freight.isUsable(id))
			)
				return blocked();
			const app = await readApplication(record.manifest, scope.artifacts);
			signal.throwIfAborted();
			const release = {
				app,
				owner: JSON.stringify([ctx.tenant, campId, target.bindle]),
				freight: id,
				fence: input.fence,
				signal,
				write:
					action === "converge" && camp.management === CampManagement.MANAGED,
			};
			const ready = await deliver(target, release, host, ctx, input, camp);
			return response(
				ready ? ReconcileStatus.CONVERGED : ReconcileStatus.CONVERGING,
				isJsonString(ready) ? ready : desired.freightId,
			);
		} catch {
			return blocked();
		}
	}
	return {
		converge: (input, ctx) => pass(input, ctx, "converge"),
		observe: (input, ctx) => pass(input, ctx, "observe"),
	};
}
