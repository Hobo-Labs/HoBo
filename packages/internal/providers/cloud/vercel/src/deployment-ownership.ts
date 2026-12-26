import {
	claimOwnership,
	type OwnedResource,
	type ResolveRequest,
	ResolverError,
	resourceOwnerMark,
} from "@hobo/core";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";

export const VERCEL_DEPLOYMENT_OWNER_META = "hoboOwner";

export function deploymentMeta(
	request: ResolveRequest,
	operation: string,
): JsonObject {
	return {
		hoboOperation: operation,
		...(request.owner === undefined
			? undefined
			: { [VERCEL_DEPLOYMENT_OWNER_META]: resourceOwnerMark(request.owner) }),
	};
}

export function claimDeployment(
	request: ResolveRequest,
	id: string,
	meta: JsonValue | undefined,
	name = id,
): OwnedResource {
	const mark = isJsonObject(meta)
		? meta[VERCEL_DEPLOYMENT_OWNER_META]
		: undefined;
	return claimOwnership(request, {
		label: "Vercel deployment",
		name,
		physicalId: id,
		evidence: isJsonString(mark)
			? {
					kind: "mark",
					field: `${VERCEL_DEPLOYMENT_OWNER_META} metadata`,
					value: mark,
				}
			: { kind: "recorded-id" },
	});
}

export function withApprovedId(
	request: ResolveRequest,
	approvedId: string | undefined,
): ResolveRequest {
	const { physicalId: _recorded, ...ref } = request.ref;
	return {
		...request,
		ref: approvedId === undefined ? ref : { ...ref, physicalId: approvedId },
	};
}

export function refuseUnrecorded(message: string): never {
	throw new ResolverError("RESOLVER_OWNERSHIP_UNPROVEN", message);
}
