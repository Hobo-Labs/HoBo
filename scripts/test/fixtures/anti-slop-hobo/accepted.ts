const LIMIT = 64;
const bounded = new Map<string, string>();
const evicted = new Set<string>();
const registry = new Map<string, string>([["local", "local"]]);
const constant = new Set(["a", "b"]);
const filledAtLoad = new Set<string>();
for (const name of ["x", "y"]) filledAtLoad.add(name);

export function remember(key: string, value: string): string {
	const known = bounded.get(key);
	if (known !== undefined) return known;
	if (bounded.size >= LIMIT) {
		const oldest = bounded.keys().next();
		if (!oldest.done) bounded.delete(oldest.value);
	}
	bounded.set(key, value);
	return value;
}

export function handleOnce(id: string, expired: readonly string[]): boolean {
	for (const old of expired) evicted.delete(old);
	if (evicted.has(id)) return false;
	evicted.add(id);
	return true;
}

export function register(id: string, entry: string): void {
	registry.set(id, entry);
}

export function known(id: string): boolean {
	return constant.has(id) || filledAtLoad.has(id) || registry.has(id);
}

export function isFresh(stampMs: number, ttlMs: number): boolean {
	return Date.now() - stampMs < ttlMs;
}

export function waitUntil(timeoutMs: number): boolean {
	const deadline = Date.now() + timeoutMs;
	return Date.now() < deadline;
}

export function elapsed(startedMs: number): number {
	return Date.now() - startedMs;
}

type Run = { id: number; status: string };
type Fetch = (method: string, url: string) => Promise<Run>;

export async function trackDispatchedRun(request: Fetch, workflow: string) {
	const dispatched = await request(
		"POST",
		`/actions/workflows/${workflow}/dispatches`,
	);
	return request("GET", `/actions/runs/${dispatched.id}`);
}

export async function onlyJobOfTheRun(
	request: (url: string) => Promise<{ jobs: Run[] }>,
	runId: number,
) {
	await request(`/actions/runs/${runId}/rerun`);
	const { jobs } = await request(`/actions/runs/${runId}/jobs`);
	return jobs.length === 1 ? jobs[0] : undefined;
}

export async function rerunNewestFailure(
	list: (url: string) => Promise<Run[]>,
	rerun: (id: number) => Promise<void>,
) {
	const failures = await list("/actions/runs?status=failure&per_page=1");
	const target = failures[0];
	if (target !== undefined) await rerunRun(rerun, target.id);
}

async function rerunRun(rerun: (id: number) => Promise<void>, id: number) {
	await rerun(id);
}

export async function newestFailureForDisplay(
	list: (url: string) => Promise<Run[]>,
) {
	const runs = await list("/actions/runs?status=failure&per_page=1");
	return runs.at(0);
}

export async function newestStatusOfAKnownDeployment(
	request: (method: string, url: string) => Promise<Run[]>,
	deploymentId: number,
) {
	await request("POST", `/deployments/${deploymentId}/statuses`);
	return request("GET", `/deployments/${deploymentId}/statuses?per_page=1`);
}
