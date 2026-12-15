import { isDeepStrictEqual } from "node:util";
import {
	CampManagement,
	type CampTopology,
	type RealizeInput,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { yardToContract } from "@hobo/yards";
import type { ResourceMutationJournal } from "@hobo-labs/core";
import { canonicalJson } from "@hobo-labs/core";
import { z } from "zod";
import type { ApplicationBundle } from "./cd-application.js";
import type { MachineRelease } from "./cd-machine.js";
import type { YardObservation, YardRelease } from "./cd-yard-contract.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { cloneAsJson } from "./json.js";

const name = z.string().min(1).max(512);
export const yardTarget = z.strictObject({
	type: z.literal("yard"),
	station: name,
	junction: name,
	yard: name,
	productId: name.optional(),
});

function digest(parts: readonly (string | readonly string[])[]) {
	return sha256Digest(Buffer.from(JSON.stringify(parts)));
}

export function yardArtifact(app: ApplicationBundle) {
	if (app.spec.kind !== "oci")
		return {
			artifactDigest:
				app.files.size === 1
					? sha256Digest(app.entry)
					: digest(
							app.spec.files.map((path) => {
								const data = app.files.get(path);
								if (!data)
									throw new Error("Missing retained application file.");
								return [path, sha256Digest(data)];
							}),
						),
		};
	if (app.files.size !== 1 || app.entry.length > 1024)
		throw new Error("Invalid OCI descriptor.");
	const image = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
		.decode(app.entry)
		.replace(/\r?\n$/u, "");
	const [repository, hash, extra] = image.split("@");
	const artifactDigest = parseDigest(hash ?? "");
	const [authority, ...parts] = (repository ?? "").split("/");
	const [registry, port, tail] = (authority ?? "").split(":");
	if (
		!artifactDigest ||
		extra !== undefined ||
		tail !== undefined ||
		!registry ||
		!parts.length ||
		(port !== undefined &&
			(!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535)) ||
		registry
			.split(".")
			.some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part)) ||
		parts.some((part) => !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/u.test(part))
	)
		throw new Error("Supply a repository and immutable OCI image digest.");
	return { image, artifactDigest };
}

type Host = Pick<YardRelease, "tenant" | "station" | "credentials" | "http"> &
	Readonly<{
		route: YardRoute;
		camp: CampTopology;
		input: RealizeInput;
		journal: ResourceMutationJournal;
		hasValidation: (id: string) => Promise<boolean>;
		startTrail: (
			pin: Awaited<ReturnType<typeof resolveYardBinding>>["pin"],
		) => Promise<(physicalId: string) => Promise<void>>;
	}>;

export async function resolveYardBinding(
	target: z.infer<typeof yardTarget>,
	route: YardRoute,
	station: string,
	app: ApplicationBundle,
	freight: string,
	tenant: string,
	camp: string,
) {
	const { yard, junction } = route;
	const matches = route.deliveries.filter(
		(d) =>
			d.mode === "prebuilt" &&
			d.yard === yard &&
			(target.productId === undefined || d.productId === target.productId) &&
			d.kinds.includes(app.spec.kind),
	);
	const [delivery] = matches;
	if (
		!delivery ||
		matches.length !== 1 ||
		station !== target.station ||
		junction !== target.junction ||
		yard.name !== target.yard
	)
		throw new Error("The grant must select one reachable prebuilt product.");
	const bindings = yard.bindings.filter(
		(row) =>
			row.productId === delivery.productId &&
			(delivery.bindingKey === undefined ||
				delivery.bindingKey === yardBindingRowKey(row)),
	);
	const [binding] = bindings;
	if (!binding || bindings.length !== 1)
		throw new Error("The product must resolve to one registered Yard binding.");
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
	]);
	const projectionDigest = await delivery.projectionDigest?.({
		app,
		freight,
		owner,
		...artifact,
	});
	if (delivery.projectionDigest && !parseDigest(projectionDigest ?? ""))
		throw new Error("Invalid Yard projection digest.");
	const configuration = canonicalJson(
		cloneAsJson({
			...yardToContract(yard),
			bindings: [binding],
			projectionDigest,
		}),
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
			configurationDigest: sha256Digest(Buffer.from(configuration)),
			service: app.spec.bindle,
			kind: app.spec.kind,
			freight,
			artifactDigest: artifact.artifactDigest,
		},
	};
}

async function selectRelease(
	target: z.infer<typeof yardTarget>,
	release: MachineRelease,
	host: Host,
) {
	const { camp, route, tenant, station, input } = host;
	const { yard, junction } = route;
	const { desired, resolved } = input;
	const { app, freight, fence, signal } = release;
	const { delivery, pin, artifact, owner, projectionDigest } =
		await resolveYardBinding(
			target,
			route,
			station,
			app,
			freight,
			tenant,
			input.campId,
		);
	const [resource] = resolved.plan.resources;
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
		desired.freightId !== freight ||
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
		freight,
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
	return { operation, owner, artifactDigest: artifact.artifactDigest, pin };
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
	target: z.infer<typeof yardTarget>,
	release: MachineRelease,
	host: Host,
) {
	const { journal, input } = host;
	const { desired } = input;
	const { signal, write } = release;
	signal.throwIfAborted();
	const { operation, owner, artifactDigest, pin } = await selectRelease(
		target,
		release,
		host,
	);
	const mutation = {
		mutationId: `yard-apply:${desired.setId}`,
		requestDigest: digest([owner, release.freight, artifactDigest]),
	};
	const receipt = (
		setId: string,
		observed: Pick<YardObservation, "physicalId" | "artifactDigest">,
	) => ({
		mutationId: `yard-result:${setId}`,
		requestDigest: digest([
			owner,
			observed.physicalId,
			observed.artifactDigest,
		]),
	});
	async function observe() {
		signal.throwIfAborted();
		const observed = await operation.observe();
		signal.throwIfAborted();
		return observed === undefined ? undefined : observation.parse(observed);
	}
	if (journal.persistence !== "durable-cas" || !journal.inspect)
		throw new Error("Durable Yard receipts required.");
	const validated = write ? await host.startTrail(pin) : undefined;
	const current = await journal.inspect(mutation);
	let observed = await observe();
	if (observed && observed.artifactDigest !== artifactDigest) {
		if (
			!desired.predecessorSetId ||
			(await journal.inspect(receipt(desired.predecessorSetId, observed)))
				.status !== "acknowledged"
		)
			throw new Error("Unrecognized previous application.");
		observed = undefined;
	}
	if (!observed) {
		if (current.status !== "missing")
			throw new Error("A submitted deployment has no matching observation.");
		if (!write) return undefined;
		signal.throwIfAborted();
		const claim = await journal.claim(mutation);
		if (claim.status !== "claimed")
			throw new Error("A concurrent deployment won the claim.");
		signal.throwIfAborted();
		const applied = physicalId.parse(await operation.apply());
		const expected = receipt(desired.setId, {
			physicalId: applied,
			artifactDigest,
		});
		await journal.claim(expected);
		observed = await observe();
		if (!observed) return undefined;
		if (
			observed.physicalId !== applied ||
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
