import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(
	new URL("./command-induction.mts", import.meta.url),
);
const names = process.argv.slice(2);
const limit = Math.min(availableParallelism(), 4);
let reference: string | undefined;
let baseline = 0;
for (let workers = 1; workers <= limit; workers++) {
	const start = performance.now();
	const output = execFileSync(process.execPath, [checker, ...names], {
		env: { ...process.env, HOBO_PROOF_WORKERS: String(workers) },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
	});
	const elapsed = performance.now() - start;
	const steps = output.match(/^Induction /gm)?.length;
	ok(steps);
	reference ??= output;
	strictEqual(output, reference);
	if (workers === 1) baseline = elapsed;
	console.log(
		`worker limit ${workers}, ${steps} steps, ${(elapsed / 1000).toFixed(2)} s, ${(baseline / elapsed).toFixed(2)}x`,
	);
}
