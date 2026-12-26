import { spawn } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";

async function runCheck(name: string): Promise<number> {
	const start = performance.now();
	const child = spawn(process.execPath, [`--run=${name}`], {
		stdio: "inherit",
	});
	const [code, signal] = await once(child, "close");
	const seconds = ((performance.now() - start) / 1000).toFixed(3);
	console.log(`verify:check ${name} ${seconds}s exit=${signal ?? code}`);
	return code ?? 1;
}

export async function runChecks(
	names: readonly string[],
	run = runCheck,
	width = Math.min(3, availableParallelism()),
): Promise<number> {
	if (!names.length || !Number.isSafeInteger(width) || width < 1)
		throw new Error("Expected verification checks and a positive worker count");
	const queue = [...names];
	const dependent = queue.indexOf("lint:test-deps");
	const deferred =
		dependent >= 0 && queue.includes("lint:boundaries")
			? queue.splice(dependent, 1)
			: [];
	let next = 0;
	let failure = 0;
	async function worker() {
		while (!failure && next < queue.length) {
			const name = queue[next++];
			if (!name) throw new Error("Missing verification check name");
			try {
				const code = await run(name);
				failure ||= code;
				if (name === "lint:boundaries") queue.push(...deferred.splice(0));
			} catch (error) {
				console.error(name, error);
				failure ||= 1;
			}
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(width, names.length) }, worker),
	);
	return failure;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	process.exitCode = await runChecks(process.argv.slice(2));
