type Environment = Readonly<Record<string, string | undefined>>;

export function capVitestWorkers(maxWorkers: number, env?: Environment): number;
export function capVitestWorkers(
	maxWorkers: number | undefined,
	env?: Environment,
): number | undefined;
export function capVitestWorkers(
	maxWorkers: number | undefined,
	env: Environment = process.env,
): number | undefined {
	const cap = Number(env.HOBO_TEST_MAX_WORKERS);
	if (!Number.isInteger(cap) || cap < 1) return maxWorkers;
	return maxWorkers === undefined ? cap : Math.min(maxWorkers, cap);
}

export function vitestWorkerLimit(
	maxWorkers: number | undefined,
	env: Environment = process.env,
): { maxWorkers?: number } {
	const capped = capVitestWorkers(maxWorkers, env);
	return capped === undefined ? {} : { maxWorkers: capped };
}
