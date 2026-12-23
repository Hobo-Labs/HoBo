import type { Check } from "./relevant-check-policy.ts";

type Command = Pick<Check, "command" | "args">;

export function mayBuildWorkspace({ args }: Command): boolean {
	return (
		args.some((arg) => /^(?:turbo|vitest|--filter\b.*|--prefix)$/u.test(arg)) ||
		(args[0] === "run" &&
			/^(?:test|typecheck|eval|agent-plugin)(?::|$)/u.test(args[1] ?? ""))
	);
}

export async function runScheduled<T extends Command>(
	checks: readonly T[],
	concurrency: number,
	run: (check: T) => Promise<number>,
): Promise<number[]> {
	const statuses = checks.map(() => 1);
	const waiting = [...checks.entries()];
	const builds = waiting.filter(([, check]) => mayBuildWorkspace(check));
	const others = waiting.filter(([, check]) => !mayBuildWorkspace(check));
	let building = false;

	async function worker() {
		for (;;) {
			const build = building ? undefined : builds.shift();
			const next = build ?? others.shift();
			if (next === undefined) return;
			if (build) building = true;
			const [index, check] = next;
			statuses[index] = await run(check);
			if (build) building = false;
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(concurrency, checks.length) }, worker),
	);
	return statuses;
}
