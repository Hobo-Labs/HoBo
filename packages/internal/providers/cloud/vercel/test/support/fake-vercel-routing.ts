import type { TransportResponse } from "@hobo/core";
import {
	isJsonArray,
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { heldToPact } from "@hobo/testing-conformance/cloud";
import { fetchFromTransport } from "@hobo/testing-core";

export interface FakeRouting {
	live: readonly JsonObject[];
	staged: readonly JsonObject[] | null;
	rollingRelease: JsonObject | null;
	readonly calls: string[];
	readonly fetchImpl: typeof fetch;
	loseAnswerTo(call: string): void;
	refuseOnce(call: string, status: number): void;
}

const LIVE = "ver_live";
const STAGED = "ver_staged";

export function fakeVercelRouting(
	initial: {
		readonly live?: readonly JsonObject[];
		readonly staged?: readonly JsonObject[];
		readonly rollingRelease?: JsonObject;
	} = {},
): FakeRouting {
	const lost = new Set<string>();
	const refused = new Map<string, number>();
	const state: FakeRouting = {
		live: initial.live ?? [],
		staged: initial.staged ?? null,
		rollingRelease: initial.rollingRelease ?? null,
		calls: [],
		loseAnswerTo: (call) => lost.add(call),
		refuseOnce: (call, status) => refused.set(call, status),
		fetchImpl: fetchFromTransport(
			heldToPact(
				new URL("../../contracts/", import.meta.url),
				async (request) => {
					const url = new URL(request.url);
					const call = `${request.method} /${url.pathname.split("/").slice(4).join("/")}`;
					state.calls.push(call);
					const status = refused.get(call) ?? 200;
					if (refused.delete(call)) return answerWith(status, {});
					const answer = respond(
						state,
						call,
						url,
						parseJsonObject(request.body ?? "{}"),
					);
					if (lost.delete(call)) throw new Error("socket hang up");
					return answerWith(status, answer);
				},
			),
		),
	};
	return state;
}

function respond(
	state: FakeRouting,
	call: string,
	url: URL,
	body: JsonObject,
): JsonValue {
	switch (call) {
		case "GET /rolling-release/config":
			return { rollingRelease: state.rollingRelease };
		case "PATCH /rolling-release/config":
			state.rollingRelease = { ...body, canaryResponseHeader: false };
			return { rollingRelease: state.rollingRelease };
		case "DELETE /rolling-release/config":
			state.rollingRelease = null;
			return { rollingRelease: null };
		case "POST /rolling-release/start":
			return { rollingRelease: { state: "ACTIVE" } };
		case "GET /routes/versions":
			return {
				versions: [
					...(state.staged ? [{ id: STAGED, isStaging: true }] : []),
					{ id: LIVE, isLive: true },
				],
			};
		case "GET /routes":
			return {
				routes: [
					...(url.searchParams.get("versionId") === STAGED
						? (state.staged ?? [])
						: state.live),
				],
			};
		case "PUT /routes": {
			const sent = objects(body.routes);
			const base =
				body.overwrite === true
					? []
					: (state.staged ?? state.live).filter(
							(route) => !sent.some(({ id }) => id === route.id),
						);
			state.staged = [...base, ...sent];
			return { version: { id: STAGED, isStaging: true } };
		}
		case "DELETE /routes": {
			const ids = isJsonArray(body.routeIds) ? body.routeIds : [];
			state.staged = (state.staged ?? state.live).filter(
				({ id }) => !ids.includes(id ?? null),
			);
			return {
				deletedCount: ids.length,
				version: { id: STAGED, isStaging: true },
			};
		}
		case "POST /routes/versions":
			state.live = state.staged ?? state.live;
			state.staged = null;
			return { version: { id: LIVE, isLive: true } };
		default:
			throw new Error(`the fake has no answer for ${call}`);
	}
}

function objects(value: JsonValue | undefined): readonly JsonObject[] {
	return isJsonArray(value) ? value.filter(isJsonObject) : [];
}

function answerWith(status: number, body: JsonValue): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}
