import { actor, setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import {
	reportLiveFixturePassed,
	startIsolatedRivetEngine,
} from "./isolated-rivet-engine.mts";

const counter = actor({
	state: { n: 0 },
	actions: { increment: (context) => ++context.state.n },
});

const engine = await startIsolatedRivetEngine();
const callbacks = [];
const registry = setup({
	use: { counter },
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
	const handle = client.counter.getOrCreate(["test"]);
	if ((await handle.increment()) !== 1 || (await handle.increment()) !== 2)
		throw new Error("Rivet actor state did not advance");
	await engine.restart();
	if ((await handle.increment()) !== 3)
		throw new Error("Rivet actor state did not survive engine restart");
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
	throw error;
} finally {
	for (const callback of callbacks) await callback();
	await registry.shutdown();
	await engine.stop();
}
await reportLiveFixturePassed("rivet3-live-ok");
