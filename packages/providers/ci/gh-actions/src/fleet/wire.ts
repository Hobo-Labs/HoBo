import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import {
	type StrictJsonCodec,
	PostgresStrictFleetStore as PostgresStore,
	parseStartBindingInput as parseBinding,
	parseCiDemand as parseDemand,
	parseExecutionKey as parseKey,
	parseExecutionProfile as parseProfile,
	parseRunnerSlot as parseSlot,
	SqliteStrictFleetStore as SqliteStore,
} from "@hobo/ci-core/fleet";
import type { JsonObject, JsonValue } from "@hobo/core";

function isJsonObject(value: JsonValue): value is JsonObject {
	return Object.prototype.toString.call(value) === "[object Object]";
}

function rename(
	record: JsonObject,
	oldName: string,
	newName: string,
): JsonObject {
	if (!Object.hasOwn(record, oldName)) return record;
	if (Object.hasOwn(record, newName)) throw new Error("duplicate fleet field");
	return Object.fromEntries(
		Object.entries(record).map(([key, value]) => [
			key === oldName ? newName : key,
			value,
		]),
	);
}

function keyField(record: JsonObject, external: boolean): JsonObject {
	for (const [legacy, canonical, kind, engine] of [
		["githubJob", "workflowJob", "github-job", "gh-actions"],
		["daggerPipeline", "pipelineExecution", "dagger-pipeline", "dagger"],
	] as const) {
		const field = external
			? canonical
			: Object.hasOwn(record, legacy)
				? legacy
				: legacy.replace(/[A-Z]/g, (char) => "_" + char.toLowerCase());
		const value = record[field];
		if (value === undefined) continue;
		if (
			!isJsonObject(value) ||
			value.kind !== kind ||
			(value.engineId ?? value.engine_id) !== engine
		)
			throw new Error("invalid fleet execution key for this engine");
		const target = external ? legacy : canonical;
		const out = rename(record, field, target);
		if (Object.keys(out).length !== 1)
			throw new Error("ambiguous fleet execution key");
		return out;
	}
	throw new Error("unsupported fleet execution key");
}

function wireJson(type: string, json: string, external: boolean): string {
	if (
		![
			"hobo.ci.ExecutionKey",
			"hobo.ci.CiDemand",
			"hobo.ci.ExecutionClaim",
			"hobo.ci.AssignmentEvent",
			"hobo.ci.RunnerSlot",
			"hobo.ci.ExecutionProfile",
		].includes(type)
	)
		return json;
	const value: JsonValue = JSON.parse(json);
	if (!isJsonObject(value)) throw new Error("invalid fleet record");
	if (type === "hobo.ci.ExecutionKey")
		return JSON.stringify(keyField(value, external));
	if (type === "hobo.ci.ExecutionProfile") {
		const source = external ? "cluster-approved" : "kubernetes-approved";
		return value.isolation === source
			? JSON.stringify({
					...value,
					isolation: external ? "kubernetes-approved" : "cluster-approved",
				})
			: json;
	}
	if (type === "hobo.ci.RunnerSlot")
		return JSON.stringify(
			external
				? rename(value, "clusterUid", "kubernetesUid")
				: rename(
						rename(value, "kubernetes_uid", "kubernetesUid"),
						"kubernetesUid",
						"clusterUid",
					),
		);
	const field =
		type === "hobo.ci.AssignmentEvent"
			? !external && Object.hasOwn(value, "execution_key")
				? "execution_key"
				: "executionKey"
			: "key";
	const key = value[field];
	if (key === undefined) return json;
	if (!isJsonObject(key)) throw new Error("invalid fleet key");
	return JSON.stringify({ ...value, [field]: keyField(key, external) });
}

export const actionsFleetWire: StrictJsonCodec = {
	read(schema, json, options) {
		return fromJsonString(
			schema,
			wireJson(schema.typeName, json, false),
			options,
		);
	},
	write(schema, value, options) {
		return wireJson(
			schema.typeName,
			toJsonString(schema, value, options),
			true,
		);
	},
};

export const parseExecutionKey = (json: string) =>
	parseKey(json, actionsFleetWire);
export const parseExecutionProfile = (json: string) =>
	parseProfile(json, actionsFleetWire);
export const parseCiDemand = (json: string) =>
	parseDemand(json, actionsFleetWire);
export const parseRunnerSlot = (json: string) =>
	parseSlot(json, actionsFleetWire);
export const parseStartBindingInput = (
	input: Parameters<typeof parseBinding>[0],
) => parseBinding(input, actionsFleetWire);

export class SqliteStrictFleetStore extends SqliteStore {
	constructor(path: string) {
		super(path, actionsFleetWire);
	}
}

export class PostgresStrictFleetStore extends PostgresStore {
	constructor(
		pool: ConstructorParameters<typeof PostgresStore>[0],
		partition?: string,
	) {
		super(pool, partition, actionsFleetWire);
	}
}
