import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { createRivetJobActor } from "../../src/job-actor.js";
import { createRivetJobClient } from "../../src/job-client.js";
import {
	reportLiveFixturePassed,
	startIsolatedRivetEngine,
} from "./isolated-rivet-engine.mts";

let runCount = 0;
const job = createRivetJobActor({
	actorName: "jobs",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxAttempts: 4,
	maxInFlight: 4,
	authorize: () => true,
	verifyRun: () => true,
	run: (_context, input) => {
		if (
			input.attemptId !== "attempt_1234567890123456" ||
			input.payload[0] !== 7
		)
			throw new Error("incorrect job payload");
		runCount++;
	},
});

const engine = await startIsolatedRivetEngine();
const callbacks = [];
const registry = setup({
	use: { jobs: job.actor },
	noWelcome: true,
	endpoint: engine.publicUrl,
	token: engine.token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort: engine.httpPorts[0],
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	const { client } = await setupTest(
		{
			onTestFinished(callback) {
				callbacks.push(callback);
			},
		},
		registry,
	);
	const handle = client.jobs.getOrCreate(["test"]);
	const port = createRivetJobClient({
		binding: job,
		transport: { submit: (input) => handle.submit(input) },
		maxInFlight: 2,
		timeoutMs: 10_000,
		verify: () => true,
	});
	const input = {
		attemptId: "attempt_1234567890123456",
		payload: new Uint8Array([7]),
	};
	const accepted = await port.submit(input);
	if (accepted.status !== "accepted" || accepted.attemptId !== input.attemptId)
		throw new Error(
			`native job submission failed: ${JSON.stringify(accepted)}`,
		);
	const duplicate = await port.submit(input);
	if (duplicate.status !== "accepted" || duplicate.receipt !== accepted.receipt)
		throw new Error(
			`native job deduplication failed: ${JSON.stringify(duplicate)}`,
		);
	const conflict = await port.submit({
		...input,
		payload: new Uint8Array([8]),
	});
	if (conflict.status !== "rejected" || conflict.code !== "invalid-argument")
		throw new Error(`job conflict not detected: ${JSON.stringify(conflict)}`);
	const deadline = Date.now() + 20_000;
	while (runCount === 0 && Date.now() < deadline)
		await new Promise((resolve) => setTimeout(resolve, 100));
	if (runCount !== 1)
		throw new Error(`native job handler ran ${runCount} times`);
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
	throw error;
} finally {
	for (const callback of callbacks) await callback();
	await registry.shutdown();
	await engine.stop();
}
await reportLiveFixturePassed("rivet3-job-live-ok");
