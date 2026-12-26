import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";

export const FAKE_PROJECT = "hobo-demo";
export const FAKE_LOCATION = "us-central1";

export type FakeProject = Map<string, JsonObject>;

function answer(status: number, body: JsonObject): TransportResponse {
	return { status, headers: {}, body: JSON.stringify(body) };
}

function parsedBody(body: string | undefined): JsonObject {
	const parsed: JsonValue = body === undefined ? {} : JSON.parse(body);
	if (!isJsonObject(parsed)) throw new Error("fake GCP expects a JSON object");
	return parsed;
}

function mergePatch(current: JsonObject, patch: JsonObject): JsonObject {
	const merged = { ...current };
	for (const [key, value] of Object.entries(patch)) {
		const existing = merged[key];
		if (value === null) delete merged[key];
		else
			merged[key] =
				isJsonObject(existing) && isJsonObject(value)
					? mergePatch(existing, value)
					: value;
	}
	return merged;
}

function maskedPatch(
	current: JsonObject,
	patch: JsonObject,
	mask: string,
): JsonObject {
	const paths = mask.split(",");
	const replaced = new Set(paths);
	const masked = new Set(paths.map((path) => path.split(".")[0]));
	return mergePatch(
		Object.fromEntries(
			Object.entries(current).filter(([field]) => !replaced.has(field)),
		),
		Object.fromEntries(
			Object.entries(patch).filter(([field]) => masked.has(field)),
		),
	);
}

function operationAnswer(host: string): TransportResponse {
	return host === "sqladmin.googleapis.com"
		? answer(200, { name: "op-1", status: "DONE" })
		: answer(200, {
				name: `projects/${FAKE_PROJECT}/locations/${FAKE_LOCATION}/operations/op-1`,
				done: true,
			});
}

const OPERATION_HOSTS: ReadonlySet<string> = new Set([
	"sqladmin.googleapis.com",
	"run.googleapis.com",
	"redis.googleapis.com",
]);

function createdKey(url: URL, body: JsonObject): string {
	const id =
		["secretId", "serviceId", "jobId", "instanceId"]
			.map((parameter) => url.searchParams.get(parameter))
			.find((value) => value !== null) ??
		(isJsonString(body.name) ? body.name.split("/").at(-1) : undefined);
	if (id === undefined) throw new Error(`no id in a create at ${url.pathname}`);
	return `${url.host}${url.pathname}/${id}`;
}

function stored(url: URL, key: string, body: JsonObject): JsonObject {
	const path = key.slice(url.host.length);
	switch (url.host) {
		case "storage.googleapis.com":
			return body;
		case "sqladmin.googleapis.com":
			return { ...body, state: "RUNNABLE" };
		case "run.googleapis.com":
			return { ...body, name: path.slice("/v2/".length), etag: '"1"' };
		default:
			return { ...body, name: path.replace(/^\/v\d\//u, "") };
	}
}

export function createFakeGcp(project: FakeProject): HttpTransport {
	return async (request) => {
		const url = new URL(request.url);
		const body = parsedBody(request.body);
		const accepted = (record: JsonObject) =>
			OPERATION_HOSTS.has(url.host)
				? operationAnswer(url.host)
				: answer(200, record);
		const create = (key: string) => {
			if (project.has(key))
				return answer(409, { error: { code: 409, status: "ALREADY_EXISTS" } });
			const record = stored(url, key, body);
			project.set(key, record);
			return accepted(record);
		};
		const key = `${url.host}${url.pathname}`;
		if (request.method === "POST") return create(createdKey(url, body));
		if (request.method === "PUT") return create(key);
		const current = project.get(key);
		if (current === undefined)
			return answer(404, { error: { code: 404, status: "NOT_FOUND" } });
		if (request.method === "GET") return answer(200, current);
		if (request.method === "DELETE") {
			project.delete(key);
			return accepted({});
		}
		if (request.method !== "PATCH")
			throw new Error(`fake GCP does not answer ${request.method}`);
		const queryMask = url.searchParams.get("updateMask");
		const updated =
			url.host === "pubsub.googleapis.com" &&
			isJsonObject(body.topic) &&
			isJsonString(body.updateMask)
				? maskedPatch(current, body.topic, body.updateMask)
				: queryMask === null
					? mergePatch(current, body)
					: maskedPatch(current, body, queryMask);
		project.set(key, updated);
		return accepted(updated);
	};
}
