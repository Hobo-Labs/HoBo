import { Buffer } from "node:buffer";
import { types } from "node:util";
import { JOB_MAX_PAYLOAD_BYTES, parseJobSubmitRequest } from "@hobo/core/job";
import { type AwsHttpGraph, captureAwsHttpGraph } from "./aws-http-graph.js";
import {
	type AwsHttpEntrypoint,
	createAwsBindleApplication,
} from "./aws-http-runtime.js";
import type { BindleForAlchemy } from "./bindle.js";

export interface AwsBatchJobSource {
	run(environment: Readonly<Record<string, string | undefined>>): Promise<void>;
}
const sources = new WeakMap<object, AwsHttpGraph>();
const apply = Reflect.apply;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
const descriptor = Object.getOwnPropertyDescriptor;
const own = Object.hasOwn;
const freeze = Object.freeze;
const base64Pattern =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![\s\S])/u;

export function inspectAwsBatchJobSource(
	value: unknown,
): AwsHttpGraph | undefined {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	return apply(weakGet, sources, [value]);
}

export function defineAwsBatchJobSource<Requirements>(options: {
	readonly bindle: BindleForAlchemy<AwsHttpEntrypoint, Requirements>;
	readonly jobName: string;
}): AwsBatchJobSource {
	if (
		!options ||
		typeof options !== "object" ||
		types.isProxy(options) ||
		Reflect.ownKeys(options).length !== 2
	)
		throw new TypeError("aws_batch_source.invalid_options");
	for (const key of ["bindle", "jobName"]) {
		const field = descriptor(options, key);
		if (!field?.enumerable || !own(field, "value"))
			throw new TypeError("aws_batch_source.invalid_options");
	}
	const graph = captureAwsHttpGraph(options.bindle, options.jobName, "job");
	if (graph.bindings.length !== 0)
		throw new Error("aws_batch_source.dependencies_unsupported");
	const application = createAwsBindleApplication(
		{
			bindle: graph.bindle,
			applicationName: graph.applicationName,
			stores: {},
			verifyBinding: () => false,
		},
		"job",
	);
	let started = false;
	const source: AwsBatchJobSource = freeze({
		async run(environment: Readonly<Record<string, string | undefined>>) {
			if (
				!environment ||
				typeof environment !== "object" ||
				types.isProxy(environment) ||
				Array.isArray(environment)
			)
				throw new TypeError("aws_batch_source.invalid_environment");
			const attempt = descriptor(environment, "HOBO_JOB_ATTEMPT_ID");
			const encoded = descriptor(environment, "HOBO_JOB_PAYLOAD_BASE64");
			if (
				!attempt ||
				!own(attempt, "value") ||
				!encoded ||
				!own(encoded, "value") ||
				typeof encoded.value !== "string" ||
				encoded.value.length > Math.ceil(JOB_MAX_PAYLOAD_BYTES / 3) * 4 ||
				!base64Pattern.test(encoded.value)
			)
				throw new TypeError("aws_batch_source.invalid_environment");
			const bytes = Buffer.from(encoded.value, "base64");
			if (bytes.toString("base64") !== encoded.value)
				throw new TypeError("aws_batch_source.invalid_environment");
			const request = parseJobSubmitRequest({
				attemptId: attempt.value,
				payload: bytes,
			});
			if (started) throw new Error("aws_batch_source.already_started");
			started = true;
			const response = await application.fetch(
				new Request("https://hobo.invalid/job", {
					method: "POST",
					headers: {
						"content-type": "application/octet-stream",
						"hobo-job-attempt": request.attemptId,
					},
					body: Uint8Array.from(request.payload),
				}),
			);
			if (!response.ok) throw new Error("aws_batch_source.job_failed");
		},
	});
	apply(weakSet, sources, [source, graph]);
	return source;
}
