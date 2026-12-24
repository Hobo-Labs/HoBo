import {
	isJsonBoolean,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import {
	createPulumiAutomationAdapter,
	type runIacBackendConformance,
} from "@hobo/iac-pulumi";

type ConformanceAdapter = Parameters<
	typeof runIacBackendConformance
>[0]["adapter"];
type Report = JsonObject & { readonly kind: string };
type ResourceStatuses = Record<string, { readonly status: string }>;

function reportFrom<Result>(operation: string, result: Result): Report {
	if (!isJsonObject(result) || !isJsonString(result.kind))
		throw new Error(`Pulumi ${operation} returned no report kind`);
	return { ...result, kind: result.kind };
}

function flagFrom(report: Report, flag: string): boolean {
	const value = report[flag];
	if (!isJsonBoolean(value))
		throw new Error(`Pulumi ${report.kind} omitted ${flag}`);
	return value;
}

function objectFrom(report: Report, field: string): JsonObject {
	const value = report[field];
	if (!isJsonObject(value))
		throw new Error(`Pulumi ${report.kind} omitted ${field}`);
	return value;
}

function statusesFrom(report: Report): ResourceStatuses {
	return Object.fromEntries(
		Object.entries(objectFrom(report, "resources")).map(([name, resource]) => {
			if (!isJsonObject(resource) || !isJsonString(resource.status))
				throw new Error(`Pulumi ${report.kind} omitted the status of ${name}`);
			return [name, { status: resource.status }];
		}),
	);
}

export function createPulumiConformanceAdapter(): ConformanceAdapter {
	const adapter = createPulumiAutomationAdapter();
	return {
		async preview(program) {
			const report = reportFrom("preview", await adapter.preview(program));
			return { kind: report.kind, dirty: flagFrom(report, "dirty") };
		},
		async apply(program) {
			const report = reportFrom("apply", await adapter.apply(program));
			return {
				kind: report.kind,
				resources: objectFrom(report, "resources"),
				bindings: objectFrom(report, "bindings"),
			};
		},
		async refresh(program) {
			const report = reportFrom("refresh", await adapter.refresh(program));
			return { kind: report.kind, drifted: flagFrom(report, "drifted") };
		},
		async destroy(program) {
			const report = reportFrom("destroy", await adapter.destroy(program));
			return { kind: report.kind, resources: statusesFrom(report) };
		},
	};
}
