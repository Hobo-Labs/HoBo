import type { ParsedResourceOwner } from "../_generated/cue/core/parse.js";
import type { HttpTransport, TransportMethod } from "./http-transport.js";
import { type ResolveRequest, ResolverError } from "./resource-resolver.js";

const OWNER_MARK_LENGTH = 40;
const OWNER_NAME_MARK_LENGTH = 26;
const OWNER_DIGEST_PREFIX = "sha256:";

export function resourceOwnerMark(owner: ParsedResourceOwner): string {
	return owner.slice(
		OWNER_DIGEST_PREFIX.length,
		OWNER_DIGEST_PREFIX.length + OWNER_MARK_LENGTH,
	);
}

export function resourceOwnerNameMark(owner: ParsedResourceOwner): string {
	return resourceOwnerMark(owner).slice(0, OWNER_NAME_MARK_LENGTH);
}

// domain-view:
export type OwnershipEvidence =
	| {
			readonly kind: "mark";
			readonly field: string;
			readonly value: string | undefined;
	  }
	| { readonly kind: "recorded-id" };

// domain-view:
export interface FoundResource {
	readonly label: string;
	readonly name: string;
	readonly physicalId: string;
	readonly evidence: OwnershipEvidence;
}

class ProvenResource {
	readonly #physicalId: string;

	constructor(physicalId: string) {
		this.#physicalId = physicalId;
	}

	get physicalId(): string {
		return this.#physicalId;
	}

	static proves(value: MutationAuthority | undefined): value is OwnedResource {
		return value instanceof ProvenResource && #physicalId in value;
	}
}

export type OwnedResource = ProvenResource;

export type MutationAuthority = "observe" | "create" | OwnedResource;

export type AuthorizedCall =
	| { readonly method: "GET" | "HEAD"; readonly authority?: "observe" }
	| { readonly method: "POST"; readonly authority: MutationAuthority }
	| {
			readonly method: "PUT" | "PATCH";
			readonly authority: "create" | OwnedResource;
	  }
	| { readonly method: "DELETE"; readonly authority: OwnedResource };

export function claimOwnership(
	request: ResolveRequest,
	found: FoundResource,
): OwnedResource {
	if (!isProven(request, found)) throw unproven(request, found);
	return new ProvenResource(found.physicalId);
}

function isProven(request: ResolveRequest, found: FoundResource): boolean {
	const { imports, owner, ref } = request;
	const { evidence } = found;
	const marked = evidence.kind === "mark" && evidence.value !== undefined;
	if (!marked && imports?.includes(found.name)) return true;
	const recorded = ref.physicalId === found.physicalId;
	if (owner === undefined) return recorded;
	if (marked) {
		return [owner, resourceOwnerMark(owner)].some(
			(mark) => mark === evidence.value,
		);
	}
	if (found.name === `hobo-${resourceOwnerNameMark(owner)}`) return true;
	return evidence.kind === "recorded-id" && recorded;
}

function unproven(
	request: ResolveRequest,
	found: FoundResource,
): ResolverError {
	return new ResolverError(
		"RESOLVER_OWNERSHIP_UNPROVEN",
		`${found.label} ${JSON.stringify(found.name)} (${found.physicalId}) already exists and ${missingProof(request, found)}. HoBo did not change or delete it. ${remedy(request, found)}`,
		request.ref.productId,
	);
}

function missingProof(request: ResolveRequest, found: FoundResource): string {
	const { evidence } = found;
	if (request.owner === undefined) {
		return "this request names neither an owner nor its recorded id";
	}
	if (evidence.kind === "recorded-id") {
		return "this deployment has no record of creating it";
	}
	return evidence.value === undefined
		? `carries no ${evidence.field}`
		: `its ${evidence.field} belongs to a different deployment`;
}

function remedy(request: ResolveRequest, found: FoundResource): string {
	const rename = `Give ${JSON.stringify(request.ref.logicalId)} another name in the Bindle, or rename or remove the existing resource yourself`;
	const { evidence } = found;
	const markable = evidence.kind === "mark";
	if (markable && evidence.value !== undefined) return `${rename}.`;
	const mark =
		markable && request.owner !== undefined
			? `set its ${evidence.field} to ${JSON.stringify(resourceOwnerMark(request.owner))}, or `
			: "";
	return `${rename}. To hand it to this deployment, ${mark}add ${JSON.stringify(found.name)} to the names it imports.`;
}

const READ_METHODS: ReadonlySet<TransportMethod> = new Set(["GET", "HEAD"]);

export function guardMutations(
	inner: HttpTransport,
	productId: string,
): HttpTransport {
	return async (request) => {
		const { authority } = request;
		if (!permits(request.method, authority)) {
			throw new ResolverError(
				"RESOLVER_OWNERSHIP_UNPROVEN",
				`${request.method} ${new URL(request.url).pathname} was stopped before it was sent: ${productId} supplied ${authority === undefined ? "no authority" : JSON.stringify(authority)} for it. A change or delete needs the resource claimOwnership returns`,
				productId,
			);
		}
		return inner(request);
	};
}

function permits(
	method: TransportMethod,
	authority: MutationAuthority | undefined,
): boolean {
	if (READ_METHODS.has(method)) return true;
	if (ProvenResource.proves(authority)) return true;
	if (method === "POST")
		return authority === "observe" || authority === "create";
	return method !== "DELETE" && authority === "create";
}
