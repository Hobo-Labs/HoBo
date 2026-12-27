import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { BUILT_PACKAGES } from "../ci/state-machine-scope.mts";

const START_SECONDS = 180;

function run(
	command: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): void {
	const { error, status } = spawnSync(command, args, { stdio: "inherit", env });
	if (error) throw error;
	if (status !== 0) process.exit(status ?? 1);
}

run("pnpm", [
	"exec",
	"turbo",
	"run",
	"build",
	...BUILT_PACKAGES.map((name) => `--filter=${name}`),
	"--output-logs=new-only",
]);
run(
	"bash",
	[
		"scripts/checks/all-state-machines.sh",
		`--jobs=${Math.min(99, Math.max(1, availableParallelism() - 1))}`,
		`--start-seconds=${START_SECONDS}`,
		...process.argv.slice(2),
	],
	{ ...process.env, HOBO_FORMAL_BUILT_PACKAGES: BUILT_PACKAGES.join(" ") },
);
