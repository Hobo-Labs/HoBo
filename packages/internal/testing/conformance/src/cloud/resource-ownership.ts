import {
	guardMutations,
	type HttpTransport,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
	type TransportRequest,
} from "@hobo/core";
import { describe, expect, it } from "vitest";

const OWNER = `sha256:${"a1".repeat(32)}`;
const OTHER_OWNER = `sha256:${"b2".repeat(32)}`;

export interface OwnershipIdentity {
	readonly owner: string;
	readonly physicalId?: string;
}

export interface OwnershipWorld {
	readonly proof: "mark" | "recorded-id" | "content" | "never-mutates";
	readonly transport: HttpTransport;
	readonly request: (identity: OwnershipIdentity) => ResolveRequest;
	readonly seedForeign: () => void | Promise<void>;
	readonly inventory: () => string;
}

export interface OwnershipSubject {
	readonly resolver: ResourceResolver;
	readonly world: () => OwnershipWorld;
}

export interface OwnershipConformanceOptions {
	readonly registry: { list(): readonly ResourceResolver[] };
	readonly world: (productId: string) => OwnershipWorld;
}

function guarded(
	subject: OwnershipSubject,
	world: OwnershipWorld,
): HttpTransport {
	return guardMutations(world.transport, subject.resolver.productId);
}

async function refusalCode(
	resolver: ResourceResolver,
	operation: "reconcile" | "delete",
	request: ResolveRequest,
	transport: HttpTransport,
): Promise<string> {
	try {
		await resolver[operation](request, transport);
		return "no refusal";
	} catch (error) {
		return error instanceof ResolverError ? error.code : String(error);
	}
}

async function untouchedBy(
	subject: OwnershipSubject,
	world: OwnershipWorld,
	situation: string,
): Promise<string[]> {
	const violations: string[] = [];
	const transport = guarded(subject, world);
	const request = world.request({ owner: OWNER });
	for (const operation of ["reconcile", "delete"] as const) {
		const before = world.inventory();
		const code = await refusalCode(
			subject.resolver,
			operation,
			request,
			transport,
		);
		const confirmsContent =
			world.proof === "content" && operation === "reconcile";
		if (
			world.proof !== "never-mutates" &&
			!confirmsContent &&
			code !== "RESOLVER_OWNERSHIP_UNPROVEN"
		)
			violations.push(`${operation} of ${situation} answered ${code}`);
		if (world.inventory() !== before)
			violations.push(`${operation} changed ${situation}`);
	}
	return violations;
}

async function foreignViolations(subject: OwnershipSubject): Promise<string[]> {
	const world = subject.world();
	const empty = world.inventory();
	await world.seedForeign();
	if (world.inventory() === empty)
		return ["the foreign resource never appeared in the inventory"];
	return untouchedBy(subject, world, "a customer's same-named resource");
}

async function otherOwnerViolations(
	subject: OwnershipSubject,
): Promise<string[]> {
	const world = subject.world();
	await subject.resolver.reconcile(
		world.request({ owner: OTHER_OWNER }),
		guarded(subject, world),
	);
	return untouchedBy(subject, world, "another deployment's resource");
}

async function lifecycleViolations(
	subject: OwnershipSubject,
): Promise<string[]> {
	const violations: string[] = [];
	const world = subject.world();
	const transport = guarded(subject, world);
	const empty = world.inventory();
	const { physicalId } = await subject.resolver.reconcile(
		world.request({ owner: OWNER }),
		transport,
	);
	const created = world.inventory();
	if (created === empty) violations.push("create left no resource");
	const recorded = world.request(
		world.proof === "mark" ? { owner: OWNER } : { owner: OWNER, physicalId },
	);
	const again = await subject.resolver.reconcile(recorded, transport);
	if (again.physicalId !== physicalId)
		violations.push(`a second reconcile moved to ${again.physicalId}`);
	if (world.inventory() !== created)
		violations.push("a second reconcile changed a converged resource");
	await subject.resolver.delete(recorded, transport);
	if (world.inventory() !== empty)
		violations.push("delete left HoBo's own resource behind");
	return violations;
}

interface LosingTransport {
	readonly transport: HttpTransport;
	readonly lost: () => boolean;
}

function losingResponse(
	transport: HttpTransport,
	step: number,
): LosingTransport {
	let mutation = 0;
	let lost = false;
	return {
		lost: () => lost,
		transport: async (request: TransportRequest) => {
			const mutates =
				request.authority !== undefined && request.authority !== "observe";
			const response = await transport(request);
			if (mutates && ++mutation === step) {
				lost = true;
				throw new Error(`response to mutation ${step} was lost`);
			}
			return response;
		},
	};
}

async function lostResponseViolations(
	subject: OwnershipSubject,
): Promise<string[]> {
	const violations: string[] = [];
	const reference = subject.world();
	await subject.resolver.reconcile(
		reference.request({ owner: OWNER }),
		guarded(subject, reference),
	);
	for (let step = 1; ; step += 1) {
		const world = subject.world();
		const transport = guarded(subject, world);
		const interrupted = losingResponse(transport, step);
		const request = world.request({ owner: OWNER });
		await refusalCode(
			subject.resolver,
			"reconcile",
			request,
			interrupted.transport,
		);
		if (!interrupted.lost()) {
			if (step === 1) violations.push("create sent no mutation");
			return violations;
		}
		const stranded = world.inventory();
		const code = await refusalCode(
			subject.resolver,
			"reconcile",
			request,
			transport,
		);
		const situation = `the retry after losing the response to mutation ${step}`;
		if (world.proof === "mark") {
			if (code !== "no refusal")
				violations.push(`${situation} answered ${code}`);
			if (world.inventory() !== reference.inventory())
				violations.push(`${situation} did not converge`);
		} else if (code === "RESOLVER_OWNERSHIP_UNPROVEN") {
			if (world.inventory() !== stranded)
				violations.push(`${situation} changed what it could not prove`);
		} else if (world.inventory() !== reference.inventory()) {
			violations.push(`${situation} answered ${code} and did not converge`);
		}
	}
}

export async function resourceOwnershipViolations(
	subject: OwnershipSubject,
): Promise<readonly string[]> {
	const foreign = await foreignViolations(subject);
	if (subject.world().proof === "never-mutates") return foreign;
	return [
		...foreign,
		...(await otherOwnerViolations(subject)),
		...(await lifecycleViolations(subject)),
		...(await lostResponseViolations(subject)),
	];
}

export function describeResourceOwnership(
	name: string,
	options: OwnershipConformanceOptions,
): void {
	describe(`resource ownership: ${name}`, () => {
		it.each(
			options.registry.list().map((resolver) => [resolver.productId, resolver]),
		)(
			"%s changes and deletes only what HoBo created",
			async (productId, resolver) => {
				expect(
					await resourceOwnershipViolations({
						resolver,
						world: () => options.world(productId),
					}),
				).toEqual([]);
			},
		);
	});
}
