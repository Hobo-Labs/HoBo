import { createHash } from "node:crypto";
import { canonicalJson, type RoutingPlan } from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";

export type VercelRequest = (
	path: string,
	init?: RequestInit,
) => Promise<{ ok: boolean; status: number; body: JsonValue }>;

export interface RouteOwner {
	readonly idPrefix: string;
	readonly description: string;
}

export interface VercelRoute {
	readonly id: string;
	readonly owned: boolean;
	readonly enabled: boolean;
}

interface RouteListing {
	readonly kind: "routes";
	readonly routes: readonly VercelRoute[];
	readonly records: readonly JsonObject[];
	readonly stagedVersionId?: string;
}

interface UnreadableRoutes {
	readonly kind: "unreadable";
	readonly status: number;
}

export type RouteInventory =
	| RouteListing
	| UnreadableRoutes
	| { readonly kind: "refused"; readonly note: string };

export interface RollingReleaseConfig {
	readonly target: string;
	readonly stages: readonly {
		readonly targetPercentage: number;
		readonly requireApproval: boolean;
	}[];
}

export function routeOwner(plan: RoutingPlan): RouteOwner {
	const digest = createHash("sha256")
		.update(JSON.stringify([plan.intent.tenantId, plan.planId]))
		.digest("hex")
		.slice(0, 24);
	return {
		idPrefix: `hobo-${digest}-`,
		description: `hobo-managed route ${digest}`,
	};
}

export async function readRoutes(
	request: VercelRequest,
	routesPath: string,
	owner: RouteOwner,
): Promise<RouteInventory> {
	const versions = await request(`${routesPath}/versions`);
	const listed = versions.ok ? routeVersions(versions.body) : undefined;
	if (!listed) return { kind: "unreadable", status: versions.status };
	const staged = listed.find((version) => version.isStaging === true);
	if (!staged) return listRoutes(request, routesPath, owner);
	const stagedRoutes = await listRoutes(request, routesPath, owner, staged.id);
	if (stagedRoutes.kind !== "routes") return stagedRoutes;
	const live = listed.find((version) => version.isLive === true);
	const liveRoutes = live
		? await listRoutes(request, routesPath, owner, live.id)
		: { kind: "routes" as const, records: [] };
	if (liveRoutes.kind !== "routes") return liveRoutes;
	const before = liveRoutes.records;
	const after = stagedRoutes.records;
	const onlyOwnRoutesDiffer =
		canonicalJson([...before]) !== canonicalJson([...after]) &&
		canonicalJson(before.filter((route) => !isOwned(route, owner))) ===
			canonicalJson(after.filter((route) => !isOwned(route, owner)));
	if (!onlyOwnRoutesDiffer) {
		return {
			kind: "refused",
			note: `staged route version ${staged.id} holds changes HoBo did not make; promote or discard it in Vercel first`,
		};
	}
	return { ...stagedRoutes, stagedVersionId: staged.id };
}

export async function listRoutes(
	request: VercelRequest,
	routesPath: string,
	owner: RouteOwner,
	versionId?: string,
): Promise<RouteListing | UnreadableRoutes> {
	const response = await request(
		versionId === undefined
			? routesPath
			: `${routesPath}?versionId=${encodeURIComponent(versionId)}`,
	);
	const records = response.ok ? routeRecords(response.body) : undefined;
	if (!records) return { kind: "unreadable", status: response.status };
	return {
		kind: "routes",
		records,
		routes: records.map((route) => ({
			id: route.id,
			owned: isOwned(route, owner),
			enabled: route.enabled !== false,
		})),
	};
}

type RouteRecord = JsonObject & { readonly id: string };

function routeRecords(body: JsonValue): readonly RouteRecord[] | undefined {
	if (!isJsonObject(body) || !isJsonArray(body.routes)) return undefined;
	const records = body.routes.filter(
		(route): route is RouteRecord =>
			isJsonObject(route) && isJsonString(route.id),
	);
	return records.length === body.routes.length ? records : undefined;
}

function routeVersions(
	body: JsonValue,
): readonly (JsonObject & { readonly id: string })[] | undefined {
	if (!isJsonObject(body) || !isJsonArray(body.versions)) return undefined;
	const versions = body.versions.filter(
		(version): version is JsonObject & { readonly id: string } =>
			isJsonObject(version) && isJsonString(version.id),
	);
	return versions.length === body.versions.length ? versions : undefined;
}

function isOwned(route: JsonObject, owner: RouteOwner): boolean {
	return (
		isJsonString(route.id) &&
		route.id.startsWith(owner.idPrefix) &&
		route.description === owner.description
	);
}

export function rollingReleaseConfig(
	body: JsonValue,
): JsonObject | null | undefined {
	if (!isJsonObject(body)) return undefined;
	const config = body.rollingRelease;
	return config === null || isJsonObject(config) ? config : undefined;
}

export function sameRollingRelease(
	found: JsonObject,
	desired: RollingReleaseConfig,
): boolean {
	if (found.target !== desired.target || !isJsonArray(found.stages))
		return false;
	return (
		found.stages.length === desired.stages.length &&
		found.stages.every((stage, index) => {
			const expected = desired.stages[index];
			return (
				isJsonObject(stage) &&
				isJsonNumber(stage.targetPercentage) &&
				stage.targetPercentage === expected?.targetPercentage &&
				(stage.requireApproval ?? false) === expected.requireApproval &&
				!stage.duration &&
				!isTrue(stage.linearShift)
			);
		}) &&
		!isTrue(found.canaryResponseHeader)
	);
}

function isTrue(value: JsonValue | undefined): boolean {
	return isJsonBoolean(value) && value;
}
