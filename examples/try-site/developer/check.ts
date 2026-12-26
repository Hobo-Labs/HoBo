import assert from "node:assert/strict";
import { chooseStore, StoreRefused } from "./choose-store.js";
import { askInOrder, type DeveloperExample, runOffline } from "./example.js";
import { checkPlace, localStore } from "./local-store.js";
import { serveApi } from "./serve.js";

type Report = (step: string) => void;

export async function checkExample<Store>(
	example: DeveloperExample<Store>,
	report: Report,
	signal: AbortSignal,
) {
	const steps: string[] = [];
	const done = (step: string) => {
		steps.push(step);
		report(step);
		signal.throwIfAborted();
	};
	const { answers: expected } = await runOffline(example);
	const local = localStore(example, checkPlace(example));
	await local.remove();
	assert.deepEqual(await local.leftovers(), []);

	const session = async () => {
		const opened = await local.start(signal);
		const site = await serveApi(example.api(opened.store), 0);
		return {
			software: opened.software,
			ask: (requests: DeveloperExample<Store>["walkthrough"]) =>
				askInOrder(fetch, requests, site.url),
			async [Symbol.asyncDispose]() {
				await site[Symbol.asyncDispose]();
				await opened.close();
			},
		};
	};

	try {
		let software: string;
		let kept: Awaited<ReturnType<typeof askInOrder>>;
		{
			await using api = await session();
			software = api.software;
			for (const port of await local.publishedPorts())
				assert.match(port, /^127\.0\.0\.1:/u);
			assert.deepEqual(await api.ask(example.walkthrough), expected);
			done("clean start: gives the same answers as the offline fixture");
			const [refused] = await api.ask([example.refused]);
			assert.match(refused?.result ?? "", /^400 /u);
			done("clean start: refuses a request with a bad value");
			for (const id of Object.keys(example.stores.others))
				assert.throws(() => chooseStore(example, id), StoreRefused);
			done("clean start: refuses each store that doesn’t fit");
			kept = await api.ask([example.kept]);
			await local.stop();
			const [stopped] = await api.ask([example.kept]);
			assert.equal(stopped?.result, '503 {"error":"store-unavailable"}');
			done("stopped store: answers 503");
			const again = await local.start(signal);
			await again.close();
			assert.deepEqual(await api.ask([example.kept]), kept);
			done("stopped store: recovers when the store starts again");
		}
		await local.stop();
		{
			await using api = await session();
			assert.deepEqual(await api.ask([example.kept]), kept);
			done("restart: keeps the data");
		}
		await local.removeContainer();
		{
			await using api = await session();
			assert.deepEqual(await api.ask([example.kept]), kept);
			done("lost container: keeps the data in a new one");
		}
		await local.remove();
		assert.deepEqual(await local.leftovers(), []);
		{
			await using api = await session();
			assert.notDeepEqual(await api.ask([example.kept]), kept);
			done("after reset: the old data is gone");
			assert.deepEqual(await api.ask(example.walkthrough), expected);
			done("after reset: gives the same answers again");
		}
		return { software: [software], steps };
	} catch (error) {
		signal.throwIfAborted();
		throw error;
	} finally {
		await local.remove();
		assert.deepEqual(await local.leftovers(), []);
	}
}
