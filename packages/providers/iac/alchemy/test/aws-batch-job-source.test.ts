import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import {
	defineAwsBatchJobSource,
	inspectAwsBatchJobSource,
} from "../src/aws-batch-job-source.js";

function sourceFor(
	handler: (request: Request) => Response | Promise<Response>,
) {
	const definition = bindle("shop", (b) => ({
		worker: b
			.job(() => handler)
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	return defineAwsBatchJobSource({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		jobName: "worker",
	});
}
const env = {
	HOBO_JOB_ATTEMPT_ID: "job_attempt_123456",
	HOBO_JOB_PAYLOAD_BASE64: "AP8H",
};
it("runs the bound job once with exact bytes and the submission identity", async () => {
	let observed: number[] = [];
	let attempt = "";
	const source = sourceFor(async (request) => {
		observed = [...new Uint8Array(await request.arrayBuffer())];
		attempt = request.headers.get("hobo-job-attempt") ?? "";
		return new Response(null, { status: 204 });
	});
	expect(inspectAwsBatchJobSource(source)?.applicationName).toBe("worker");
	expect(inspectAwsBatchJobSource({ ...source })).toBeUndefined();
	await source.run(env);
	expect(observed).toEqual([0, 255, 7]);
	expect(attempt).toBe(env.HOBO_JOB_ATTEMPT_ID);
	await expect(source.run(env)).rejects.toThrow("already_started");
});
it("rejects invalid input before invoking the job", async () => {
	let calls = 0;
	const source = sourceFor(() => {
		calls++;
		return new Response("ok");
	});
	for (const bad of [
		{ ...env, HOBO_JOB_ATTEMPT_ID: "short" },
		{ ...env, HOBO_JOB_PAYLOAD_BASE64: "AP8H!" },
		{ ...env, HOBO_JOB_PAYLOAD_BASE64: "AAAA".repeat(1400) },
		{ ...env, HOBO_JOB_PAYLOAD_BASE64: "AB==" },
	])
		await expect(source.run(bad)).rejects.toThrow();
	expect(calls).toBe(0);
	await source.run(env);
	expect(calls).toBe(1);
});
it("reports a failed handler rather than declaring completion", async () => {
	const source = sourceFor(() => new Response(null, { status: 500 }));
	await expect(source.run(env)).rejects.toThrow("job_failed");
});
