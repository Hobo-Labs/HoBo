import { createHash } from "node:crypto";
import type { RoutingPlan } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { checkLoadBalancingPage } from "./_generated/cue/data_models/parse.js";
import type {
	DnsPagination,
	LoadBalancingResource,
} from "./_generated/cue/data_models/types.js";
import { checkPagination, pageSize } from "./pagination.js";

export type CloudflareRequest = (
	path: string,
	init?: RequestInit,
) => Promise<{
	readonly ok: boolean;
	readonly status: number;
	readonly body: JsonValue;
}>;

export type CloudflareInventory =
	| { readonly ok: true; readonly resources: readonly LoadBalancingResource[] }
	| { readonly ok: false; readonly status: number };

export type OwnedResource =
	| { readonly kind: "absent" }
	| { readonly kind: "owned"; readonly id: string }
	| { readonly kind: "conflict" };

const MAX_POOL_NAME = 64;

export function sanitizeName(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]+/gu, "-").slice(0, MAX_POOL_NAME);
}

function identityDigest(...parts: readonly string[]): string {
	return createHash("sha256")
		.update(JSON.stringify(parts))
		.digest("hex")
		.slice(0, 24);
}

export function routeMarker(zoneId: string, plan: RoutingPlan): string {
	const { tenantId, service } = plan.intent;
	return `hobo-managed route ${identityDigest(tenantId, zoneId, service.toLowerCase())}`;
}

export function dnsRecordMarker(tenantId: string, zoneId: string): string {
	return `hobo-managed dns ${identityDigest(tenantId, zoneId)}`;
}

export function poolName(
	marker: string,
	backendId: string,
	address: string,
): string {
	const digest = identityDigest(marker, backendId, address);
	const readable = MAX_POOL_NAME - "hobo--".length - digest.length;
	return `hobo-${sanitizeName(backendId).slice(0, readable)}-${digest}`;
}

export async function listLoadBalancing(
	request: CloudflareRequest,
	path: string,
): Promise<CloudflareInventory> {
	const byId = new Map<string, LoadBalancingResource>();
	let first: DnsPagination | undefined;
	for (let page = 1; ; page++) {
		const suffix = page === 1 ? "" : `&page=${page}`;
		const response = await request(`${path}?per_page=${pageSize}${suffix}`);
		const parsed = checkLoadBalancingPage(response.body);
		if (!response.ok || !parsed.ok)
			return { ok: false, status: response.status };
		const { result, result_info: info } = parsed.value;
		let total: number;
		try {
			total = checkPagination("load balancing", info, {
				first,
				page,
				count: result.length,
				seen: byId.size,
			});
		} catch {
			return { ok: false, status: response.status };
		}
		first ??= info;
		for (const resource of result) {
			if (byId.has(resource.id)) return { ok: false, status: response.status };
			byId.set(resource.id, resource);
		}
		if (byId.size === total) return { ok: true, resources: [...byId.values()] };
	}
}

export function findOwned(
	resources: readonly LoadBalancingResource[],
	name: string,
	marker: string,
	address?: string,
): OwnedResource {
	const named = resources.filter(
		(resource) => resource.name.toLowerCase() === name.toLowerCase(),
	);
	const [match] = named;
	if (!match) return { kind: "absent" };
	const serves =
		address === undefined ||
		(match.origins?.length === 1 && match.origins[0]?.address === address);
	return named.length === 1 && match.description === marker && serves
		? { kind: "owned", id: match.id }
		: { kind: "conflict" };
}
