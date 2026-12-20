const tokens = new Map<string, string>();
export const seen = new Set<string>();

export function cachedToken(key: string, mint: () => string): string {
	const known = tokens.get(key);
	if (known !== undefined) return known;
	const minted = mint();
	tokens.set(key, minted);
	return minted;
}

export function firstSighting(id: string): boolean {
	if (seen.has(id)) return false;
	seen.add(id);
	return true;
}

export function recent(stampMs: number, ttlMs: number): boolean {
	return Date.now() - stampMs < ttlMs;
}

export function stale(stampMs: number, maxAgeMs: number): boolean {
	return maxAgeMs <= Date.now() - stampMs;
}

type Listing = { workflow_runs: { id: number }[] };
type Request = (method: string, url: string) => Promise<Listing>;

export function createRunsClient(request: Request) {
	return {
		async dispatchWorkflow(workflow: string) {
			await request("POST", `/actions/workflows/${workflow}/dispatches`);
		},
		async findDispatchedRun(workflow: string) {
			const listing = await request(
				"GET",
				`/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=1`,
			);
			return listing.workflow_runs[0];
		},
	};
}

type Deployments = { id: string }[];
declare function latestDeployment(deployments: Deployments): string;

export async function deployThenTakeNewest(api: {
	deploy(site: string): Promise<void>;
	list(query: Record<string, number>): Promise<Deployments>;
}) {
	await api.deploy("site");
	const deployments = await api.list({ per_page: 1 });
	return deployments.at(0)?.id ?? latestDeployment(deployments);
}
