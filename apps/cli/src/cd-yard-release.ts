import { isDeepStrictEqual } from "node:util";
import {
	CampManagement,
	type CampTopology,
	type RealizeInput,
	type SetId,
	SetOrigin,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { parseCapabilityRequirement } from "@hobo/manifest-profiles";
import { yardToContract } from "@hobo/yards";
import type { ResourceMutationJournal } from "@hobo-labs/core";
import { canonicalJson } from "@hobo-labs/core";
import { yardArtifact } from "@hobo-labs/platform-sdk/providers/prebuilt";
import { z } from "zod";
import type { ApplicationBundle } from "./cd-application.js";
import {
	ApplicationDrift,
	type hostContact,
	modified,
} from "./cd-application-drift.js";
import { serviceName } from "./cd-application-services.js";
import type { MachineRelease } from "./cd-machine.js";
import type { YardObservation, YardRelease } from "./cd-yard-contract.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { selectYardDelivery } from "./cd-yard-selection.js";
import { yardTrafficPin } from "./cd-yard-traffic.js";
import { cloneAsJson, isJsonObject } from "./json.js";

const name = z.string().min(1).max(512);
export const yardTarget = z.strictObject({
	type: z.literal("yard"),
	station: name,
	junction: name,
	yard: name,
	productId: name.optional(),
	products: z
		.array(z.strictObject({ resource: serviceName, productId: name }))
		.min(1)
		.max(32)
		.optional(),
});

function digest(parts: readonly string[]) {
	return sha256Digest(Buffer.from(JSON.stringify(parts)));
}

export { yardArtifact };

export function yardConfigurationDigest(
	yard: YardRoute["yard"],
	binding: YardRoute["yard"]["bindings"][number],
	projectionDigest: string | undefined,
	options?: {
		evidence: Awaited<ReturnType<typeof selectYardDelivery>>["evidence"];
		traffic: ReturnType<typeof yardTrafficPin> | undefined;
		resource: string | undefined;
	},
) {
	const configuration = canonicalJson(
		cloneAsJson({
			...yardToContract(yard),
			bindings: [binding],
			...options,
			projectionDigest,
		}),
	);
	return sha256Digest(Buffer.from(configuration));
}

type Host = Pick<YardRelease, "tenant" | "station" | "credentials" | "http"> &
	Readonly<{
		route: YardRoute;
		now: () => number;
		camp: CampTopology;
		input: RealizeInput;
		journal: ResourceMutationJournal;
		ask: ReturnType<typeof hostContact>["ask"];
		authorize?: () => Promise<void>;
		hasValidation: (id: string) => Promise<boolean>;
		predecessor: (setId: string) => Promise<string | undefined>;
		startTrail: (
			pin: Awaited<ReturnType<typeof resolveYardBinding>>["pin"],
		) => Promise<(physicalId: string) => Promise<void>>;
	}>;

export async function resolveYardBinding(
	target: z.infer<typeof yardTarget>,
	route: YardRoute,
	station: string,
	app: ApplicationBundle,
	build: string,
	tenant: string,
	camp: string,
	nowMs: number,
) {
	const { yard, junction } = route;
	const resource = app.resource ?? "application";
	if (
		station !== target.station ||
		junction !== target.junction ||
		yard.name !== target.yard
	)
		throw new Error("The grant must address this Station, Junction and Yard.");
	const configured = target.products?.filter((p) => p.resource === resource);
	if (configured && (configured.length !== 1 || target.productId))
		throw new Error("The grant requires a unique product per service.");
	const { delivery, binding, evidence } = await selectYardDelivery({
		route,
		app,
		station,
		camp,
		tenant,
		build,
		resource,
		nowMs,
		productId: configured?.[0]?.productId ?? target.productId,
		policy: route.selection,
		requirement: app.spec.requirement
			? parseCapabilityRequirement(app.spec.requirement)
			: undefined,
	});
	const traffic =
		route.traffic?.resource === resource
			? yardTrafficPin(route.traffic)
			: undefined;
	const artifact = yardArtifact(app);
	const owner = digest([
		tenant,
		station,
		junction,
		yard.name,
		yard.providerId,
		camp,
		app.spec.bindle,
		delivery.productId,
		...(app.resource ? [app.resource] : []),
	]);
	const projectionDigest = await delivery.projectionDigest?.({
		app,
		build,
		owner,
		...artifact,
	});
	if (delivery.projectionDigest && !parseDigest(projectionDigest ?? ""))
		throw new Error("Invalid Yard projection digest.");
	const configurationDigest = yardConfigurationDigest(
		yard,
		binding,
		projectionDigest,
		{
			evidence,
			traffic,
			resource: app.resource,
		},
	);
	return {
		delivery,
		artifact,
		owner,
		projectionDigest,
		pin: {
			station,
			junction,
			yard: yard.name,
			provider: yard.providerId,
			productId: delivery.productId,
			binding: yardBindingRowKey(binding),
			configurationDigest,
			service: app.spec.bindle,
			...(app.resource && { resource: app.resource }),
			...(traffic && { traffic }),
			...(evidence && { selection: evidence }),
			kind: app.spec.kind,
			build,
			artifactDigest: artifact.artifactDigest,
		},
	};
}

export async function prepareYardRelease(
	target: z.infer<typeof yardTarget>,
	release: MachineRelease,
	host: Host,
) {
	const { camp, route, tenant, station, input } = host;
	const { yard, junction } = route;
	const { desired, resolved } = input;
	const { app, build, fence, signal } = release;
	const { delivery, pin, artifact, owner, projectionDigest } =
		await resolveYardBinding(
			target,
			route,
			station,
			app,
			build,
			tenant,
			input.campId,
			host.now(),
		);
	const resource = resolved.plan.resources.find(
		(r) => r.name === (app.resource ?? "application"),
	);
	if (
		resource?.provider !== pin.provider ||
		resource.productId !== pin.productId ||
		!isDeepStrictEqual(resource.realizationParameters?.yardBinding, pin) ||
		!station ||
		station !== target.station ||
		camp.stationId !== station ||
		junction !== target.junction ||
		yard.name !== target.yard ||
		yard.name !== camp.yardId ||
		camp.provider !== yard.providerId ||
		(camp.physicalCampId ?? camp.campId) !== input.campId ||
		(release.write && camp.management !== CampManagement.MANAGED) ||
		desired.buildId !== build ||
		input.fence !== fence ||
		desired.tenant !== tenant ||
		desired.environment !== camp.envType ||
		resolved.environment !== camp.envType ||
		desired.contentHash !== resolved.contentHash ||
		desired.planHash !== resolved.planHash ||
		!desired.setId ||
		fence < 1n
	)
		throw new Error(
			"The registered route does not match the approved deployment.",
		);
	const productId = delivery.productId;

	const operation = delivery.prepare({
		projectionDigest,
		yard,
		tenant,
		station,
		junction,
		camp: input.campId,
		environment: camp.envType,
		productId,
		app,
		build,
		owner,
		fence,
		signal,
		...artifact,
		http: host.http,
		credentials: {
			resolve(ref, scope) {
				signal.throwIfAborted();
				if (
					!ref.startsWith("owner://") ||
					scope !== `cd-realize:${input.campId}`
				)
					throw new Error("Unscoped credential request.");
				return host.credentials.resolve(ref, scope);
			},
		},
	});
	if (
		!(operation.apply instanceof Function) ||
		!(operation.observe instanceof Function)
	)
		throw new Error("A Yard must support apply and observation.");
	return {
		operation,
		owner,
		artifactDigest: artifact.artifactDigest,
		pin,
		host,
		release,
	};
}

export function replaceableUnsent(
	resources: RealizeInput["resolved"]["plan"]["resources"],
) {
	return resources.every(({ realizationParameters }) => {
		const pin = realizationParameters?.yardBinding;
		return (
			!realizationParameters?.yardMigration && isJsonObject(pin) && !pin.traffic
		);
	});
}
export function validSet(id: string): id is SetId {
	return /^set_[a-f0-9]{32}$/u.test(id);
}
const physicalId = z
	.string()
	.min(1)
	.max(2048)
	.regex(/^[^\s\p{Cc}]+$/u);
const observation = z.strictObject({
	physicalId,
	artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
	ready: z.boolean(),
});
export async function publishToYard(
	prepared: Awaited<ReturnType<typeof prepareYardRelease>>,
) {
	const { operation, owner, artifactDigest, pin, host, release } = prepared;
	const { journal, input } = host;
	const { desired } = input;
	const { signal, write } = release;
	const suffix = release.app.resource ? ":" + release.app.resource : "";
	signal.throwIfAborted();
	if (
		pin.selection?.expiresAtMs !== undefined &&
		host.now() >= pin.selection.expiresAtMs
	)
		throw new Error("Expired Yard quote.");
	const send = (setId: string) => ({
		mutationId: `yard-apply:${setId}${suffix}`,
		requestDigest: digest([owner, release.build, artifactDigest]),
	});
	const mutation = send(desired.setId);
	const receipt = (
		setId: string,
		observed: Pick<YardObservation, "physicalId" | "artifactDigest">,
	) => ({
		mutationId: `yard-result:${setId}${suffix}`,
		requestDigest: digest([
			owner,
			observed.physicalId,
			observed.artifactDigest,
		]),
	});
	async function observe() {
		signal.throwIfAborted();
		const observed = await host.ask(() => operation.observe(), true);
		signal.throwIfAborted();
		return observed === undefined ? undefined : observation.parse(observed);
	}
	if (journal.persistence !== "durable-cas" || !journal.inspect)
		throw new Error("Durable Yard receipts required.");
	const validated = write ? await host.startTrail(pin) : undefined;
	const current = await journal.inspect(mutation);
	let observed = await observe();
	const applied = current.status === "acknowledged";
	const drift = (physicalId: string, driftKind: string) =>
		new ApplicationDrift([
			{
				resource: release.app.resource ?? "application",
				physicalId,
				driftKind,
			},
		]);
	if (observed && observed.artifactDigest !== artifactDigest) {
		if (applied) throw drift(observed.physicalId, modified(["artifactDigest"]));
		const parameters = input.resolved.plan.resources[0]?.realizationParameters;
		const restoredDestination =
			desired.origin === SetOrigin.ROLLBACK && parameters?.yardSource;
		if (pin.traffic || (parameters?.yardMigration && !restoredDestination))
			throw new Error(
				"This rollout must preserve the incumbent in a separate revision.",
			);
		let previous: string | undefined = desired.predecessorSetId;
		while (
			previous &&
			(await journal.inspect(receipt(previous, observed))).status ===
				"missing" &&
			(await journal.inspect(send(previous))).status === "missing"
		)
			previous = await host.predecessor(previous);
		if (
			!previous ||
			(await journal.inspect(receipt(previous, observed))).status !==
				"acknowledged"
		)
			throw new Error("Unrecognized previous application.");
		observed = undefined;
	}
	if (!observed) {
		if (applied) throw drift("", "deleted");
		if (current.status !== "missing")
			throw new Error("A submitted deployment has no matching observation.");
		if (!write) return undefined;
		signal.throwIfAborted();
		const claim = await journal.claim(mutation);
		if (claim.status !== "claimed")
			throw new Error("A concurrent deployment won the claim.");
		signal.throwIfAborted();
		await host.authorize?.();
		const created = physicalId.parse(await operation.apply());
		const expected = receipt(desired.setId, {
			physicalId: created,
			artifactDigest,
		});
		await journal.claim(expected);
		observed = await observe();
		if (!observed) return undefined;
		if (
			observed.physicalId !== created ||
			observed.artifactDigest !== artifactDigest
		)
			throw new Error("The provider did not confirm the deployed artifact.");
	}
	const expected = receipt(desired.setId, observed);
	const recorded = await journal.inspect(expected);
	if (recorded.status !== "acknowledged" || current.status !== "acknowledged") {
		if (!write)
			return host.camp.management === CampManagement.OBSERVE_ONLY &&
				observed.ready
				? observed.physicalId
				: undefined;
		signal.throwIfAborted();
		if (current.status === "missing" && recorded.status === "missing")
			await journal.claim(mutation);
		if (recorded.status === "missing") await journal.claim(expected);
		await journal.acknowledge(expected.mutationId, expected.requestDigest);
		await journal.acknowledge(mutation.mutationId, mutation.requestDigest);
	}
	if (!observed.ready) return undefined;
	if (validated) await validated(observed.physicalId);
	else if (
		host.camp.management === CampManagement.MANAGED &&
		!(await host.hasValidation(observed.physicalId))
	)
		return undefined;
	return observed.physicalId;
}
