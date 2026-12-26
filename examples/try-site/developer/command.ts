import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { checkExample } from "./check.js";
import { chooseStore, StoreRefused } from "./choose-store.js";
import { DockerFailed } from "./container.js";
import { type DeveloperExample, runOffline } from "./example.js";
import { checkPlace, localStore, StoreNotReady } from "./local-store.js";
import { PortInUse, serveApi } from "./serve.js";

class Interrupted extends Error {}

function whenInterrupted() {
	const interrupted = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"])
		process.on(signal, () => interrupted.abort(new Interrupted()));
	return interrupted.signal;
}

async function start<Store>(example: DeveloperExample<Store>, choice: string) {
	chooseStore(example, choice);
	const local = localStore(example);
	const interrupted = whenInterrupted();
	let running: Awaited<ReturnType<typeof local.start>> | undefined;
	await using site = await serveApi(
		(request) =>
			running
				? example.api(running.store)(request)
				: Promise.resolve(new Response(null, { status: 503 })),
		example.port,
	);
	console.log(
		"Starting a store on this computer. The first start downloads its container.",
	);
	try {
		running = await local.start(interrupted);
		console.log(
			`${example.title} is at ${site.url}\nPress Ctrl+C to stop. Your data is kept.`,
		);
		if (!interrupted.aborted) await once(interrupted, "abort");
	} catch (error) {
		if (!(error instanceof Interrupted)) throw error;
	} finally {
		await running?.close();
		await local.stop();
	}
	console.log("Stopped. Run the reset command to delete the data.");
}

async function demo<Store>(example: DeveloperExample<Store>) {
	const { software, answers } = await runOffline(example);
	console.log(`Local fixture in this process: ${software}`);
	for (const { request, result } of answers)
		console.log(`\n${request}\n  ${result}`);
}

async function reset<Store>(example: DeveloperExample<Store>) {
	const stores = [
		localStore(example),
		localStore(example, checkPlace(example)),
	];
	for (const store of stores) await store.remove();
	const leftovers = (
		await Promise.all(stores.map((store) => store.leftovers()))
	).flat();
	if (leftovers.length > 0)
		throw new Error(`These are still here: ${leftovers.join(", ")}`);
	console.log("Deleted the data and the container.");
}

async function check<Store>(example: DeveloperExample<Store>) {
	const git = (...args: readonly string[]) =>
		execFileSync("git", args, {
			cwd: import.meta.dirname,
			encoding: "utf8",
		}).trim();
	const revision = git("rev-parse", "HEAD");
	const uncommittedChanges = git("status", "--porcelain") !== "";
	const result = await checkExample(
		example,
		(step) =>
			console.error(`${Math.round(performance.now() / 1000)}s  ok  ${step}`),
		whenInterrupted(),
	);
	console.log(
		JSON.stringify(
			{
				execution: "local",
				date: new Date().toISOString().slice(0, 10),
				revision,
				uncommittedChanges,
				...result,
				leftovers: 0,
			},
			null,
			2,
		),
	);
}

export async function runCommand<Store>(example: DeveloperExample<Store>) {
	const usage = `Usage: pnpm -C examples/try-site ${example.id} demo|start [--store=<name>]|reset|check`;
	const actions = new Map([
		["demo", demo<Store>],
		["reset", reset<Store>],
		["check", check<Store>],
	]);
	try {
		const { positionals, values } = parseArgs({
			allowPositionals: true,
			options: { store: { type: "string" } },
		});
		const [name = ""] = positionals;
		const action = actions.get(name);
		if (positionals.length !== 1 || (name !== "start" && !action))
			throw new TypeError(usage);
		if (action && values.store !== undefined)
			throw new TypeError(`Only start takes --store.\n${usage}`);
		if (action) await action(example);
		else await start(example, values.store ?? example.stores.standard);
	} catch (error) {
		process.exitCode = 1;
		if (error instanceof Interrupted) {
			console.error("Stopped early. Deleted what the check made.");
			return;
		}
		if (
			!(error instanceof StoreRefused) &&
			!(error instanceof PortInUse) &&
			!(error instanceof DockerFailed) &&
			!(error instanceof StoreNotReady) &&
			!(error instanceof TypeError)
		)
			throw error;
		console.error(error.message);
	}
}
