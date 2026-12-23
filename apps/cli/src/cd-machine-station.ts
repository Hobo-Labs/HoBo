import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	type ReconcilerLease,
	ReconcilerRecordSchema,
	ReconcileStatus,
	type SetRecord,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { RELEASE_FILE_BYTES } from "@hobo/cd-core/feed";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	createRegistryTransport,
	type RegistrySourceTransport,
} from "@hobo/cd-core/sources";
import type {
	EnrolledMachineYard,
	ManagedRelease,
} from "./_generated/cue/controller/types.js";
import { APPLICATION_PORT, APPLICATION_PROVIDER } from "./cd-application.js";
import { parseApplicationGrant } from "./cd-application-target.js";
import { BUILD_HEADER } from "./cd-machine-service.js";
import { readProductionFile } from "./cd-production-authority.js";
import type { StagedApplication } from "./cd-release-sources.js";
import type { CdRuntime } from "./cd-runtime.js";
import { resolveYardBinding } from "./cd-yard-release.js";
import { yardTrail } from "./cd-yard-trail.js";

type Host = Pick<CdRuntime, "cd" | "productionYard">;
function refused(): never {
	throw new Error("Enrolled machine assignment unavailable.");
}

async function accepted(
	host: Host,
	machine: EnrolledMachineYard,
	campId: string,
) {
	const { reconcilerId, keyThumbprint } = machine;
	return host.cd.enrollment.active?.(
		create(ReconcilerRecordSchema, { reconcilerId, keyThumbprint }),
		campId,
	);
}

export async function reviewMachine(
	host: Host,
	input: ManagedRelease,
	machine: EnrolledMachineYard,
	staged: StagedApplication,
	ctx: CdContext,
) {
	const {
		memberKey,
		releaseId,
		target: { campId, account },
	} = input;
	const {
		application,
		binding: { buildId },
	} = staged;
	const { spec } = application;
	const { enrollment, routes } = host.productionYard ?? refused();
	const route = routes?.get(campId) ?? refused();
	if (
		route.yard.providerId !== APPLICATION_PROVIDER ||
		route.traffic ||
		route.selection ||
		spec.kind !== "static" ||
		spec.services ||
		spec.requirement ||
		spec.migrationId ||
		spec.files.length > 254 ||
		!(await accepted(host, machine, campId))
	)
		return refused();
	const grant = parseApplicationGrant(
		(await readProductionFile(enrollment.file, 8 * 1024 * 1024)).toString(
			"utf8",
		),
		ctx.tenant,
		campId,
		buildId,
	);
	if (
		grant.bindle !== spec.bindle ||
		grant.delivery.type !== "yard" ||
		grant.delivery.productId !== APPLICATION_PORT ||
		grant.delivery.products
	)
		return refused();
	const { pin, projectionDigest } = await resolveYardBinding(
		grant.delivery,
		route,
		account,
		application,
		buildId,
		ctx.tenant,
		campId,
		ctx.now(),
	);
	let remaining = 256 * 1024 * 1024;
	const files = spec.files.map((path) => {
		const bytes = application.files.get(path) ?? refused();
		if (
			bytes.length > RELEASE_FILE_BYTES ||
			bytes.length > remaining ||
			(path === spec.entry && !bytes.length)
		)
			return refused();
		remaining -= bytes.length;
		return { path, digest: sha256Digest(bytes), size: bytes.length };
	});
	if (
		pin.provider !== APPLICATION_PROVIDER ||
		pin.productId !== APPLICATION_PORT ||
		pin.resource ||
		projectionDigest !==
			planIdentity([releaseId, memberKey, machine.reconcilerId, files])
	)
		return refused();
	await enrollment.verify();
	return { machine, pin, files };
}
type Review = Awaited<ReturnType<typeof reviewMachine>>;

export async function machineIsServing(
	{ machine, files, pin }: Review,
	signal: AbortSignal,
	transport?: RegistrySourceTransport,
) {
	const { origin } = machine;
	const { http } = createRegistryTransport({
		signal,
		encoding: "latin1",
		...(transport && { transport }),
		async authorize(url, method) {
			return (
				method === "GET" &&
				url.origin === origin &&
				!url.search &&
				!url.hash &&
				!signal.aborted
			);
		},
	});
	async function read(path: string, maximum: number) {
		const route = path.split("/").map(encodeURIComponent).join("/");
		return http({
			url: `${origin}/${route}`,
			method: "GET",
			headers: { "accept-encoding": "identity", "cache-control": "no-cache" },
			timeoutMs: 10000,
			maxResponseBytes: Math.max(1, maximum),
		});
	}
	async function healthy() {
		const response = await read("healthz", 4096);
		return (
			response.status === 200 && response.headers[BUILD_HEADER] === pin.build
		);
	}
	if (!(await healthy())) return false;
	for (const { path, size, digest } of files) {
		const response = await read(path, size);
		const actual = Buffer.from(response.body, "latin1");
		if (
			response.status !== 200 ||
			actual.length !== size ||
			sha256Digest(actual) !== digest
		)
			return false;
	}
	return healthy();
}

export async function reconcileEnrolledMachine(
	host: Host,
	review: Review,
	set: SetRecord,
	lease: ReconcilerLease,
	ctx: CdContext,
	guard: () => Promise<void>,
	transport?: RegistrySourceTransport,
) {
	const { machine, pin } = review;
	const { cd } = host;
	const { campId, reconcilerId, fence } = lease;
	const resolved = await cd.desired.resolved(set);
	const resource = resolved.plan.resources[0];
	if (
		set.tenant !== ctx.tenant ||
		set.campId !== campId ||
		set.buildId !== pin.build ||
		resolved.plan.resources.length !== 1 ||
		!isDeepStrictEqual(resource?.realizationParameters?.yardBinding, pin) ||
		!(await accepted(host, machine, campId))
	)
		return refused();
	const signal = AbortSignal.any([
		...(ctx.signal ? [ctx.signal] : []),
		AbortSignal.timeout(30000),
	]);
	const finish = await yardTrail(
		cd.scope.base,
		cd.desired,
		ctx,
		{ campId, reconcilerId, desired: set, resolved, fence, signal },
		pin,
	);
	const status = await cd.desired.status(campId);
	if (
		status?.setId !== set.setId ||
		status.status === ReconcileStatus.CONVERGING
	)
		return "pending";
	if (
		status.status !== ReconcileStatus.CONVERGED ||
		status.reconcilerId !== machine.reconcilerId ||
		status.campId !== campId ||
		!/^[1-9][0-9]*$/u.test(status.fenceToken) ||
		BigInt(status.fenceToken) >= fence
	)
		return "breach";
	const [installed] = status.resources;
	if (
		status.resources.length !== 1 ||
		installed?.resource !== "application" ||
		installed.kind !== "installed" ||
		installed.physicalId !== set.buildId ||
		installed.healthy
	)
		return "breach";
	await guard();
	if (!(await machineIsServing(review, signal, transport))) return "breach";
	await guard();
	if (
		!(await accepted(host, machine, campId)) ||
		(await cd.desired.current(campId))?.setId !== set.setId ||
		!isDeepStrictEqual(await cd.desired.status(campId), status)
	)
		return refused();
	await finish(installed.physicalId);
	return "verified";
}
