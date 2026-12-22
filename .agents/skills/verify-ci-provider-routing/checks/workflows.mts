import assert from "node:assert/strict";
import {
	config,
	SHA,
} from "../../../../packages/internal/providers/ci/gh-actions/test/fixtures.ts";
import { routeProvider } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-routing.ts";
import {
	updateProviderSettings,
	parseProviderSettings,
} from "../../../../packages/internal/providers/ci/gh-actions/src/provider-settings.ts";
import { buildRunnerIntegration } from "../../../../packages/internal/providers/ci/gh-actions/src/runner-integrations.ts";

const original = config();
const connection = original.connections[0];
assert(connection);
const entry = { ...buildRunnerIntegration("blacksmith"), enabled: true };
const body = JSON.stringify(
	updateProviderSettings(
		parseProviderSettings(),
		JSON.stringify({
			integration: entry,
			routing: { repositoryIds: [101], priority: 1, publicRepositories: false },
		}),
	),
);
const url = "https://relay.example/ci/providers/route";
const request = new Request(url, {
	method: "POST",
	headers: { authorization: "Bearer workflow" },
});
let checked = 0,
	approved = 0;
for (const event of ["push", "workflow_dispatch", "pull_request"] as const) {
	for (let mask = 0; mask < 4096; mask++) {
		const fault = (bit: number) => Boolean(mask & (1 << bit));
		const configuration = {
			...original,
			connections: fault(3) ? [connection, connection] : [connection],
			accounts: fault(4) ? [] : original.accounts,
		};
		let reads = 0;
		const response = await routeProvider(
			request,
			{
				async verify(token) {
					assert.equal(token, "workflow");
					if (fault(0)) throw Error("unverified");
					return {
						iss: "https://token.actions.githubusercontent.com",
						aud: url,
						exp: 900,
						nbf: 0,
						iat: 0,
						repository_id: fault(1) ? "102" : "101",
						repository: fault(2) ? "other/repo" : "ORG/Repo",
						run_id: "71",
						run_attempt: "2",
						sha: SHA,
						workflow_sha: SHA,
						workflow_ref: "ci",
						event_name: event,
					};
				},
			},
			{
				async appRequest() {
					throw Error("unexpected App request");
				},
				async request(installation, path) {
					assert.equal(installation, 10);
					assert.equal(path, "/repos/org/repo/actions/runs/71");
					return Response.json({
						id: fault(5) ? 72 : 71,
						run_attempt: fault(6) ? 3 : 2,
						event: fault(7) ? "schedule" : event,
						status: fault(8) ? "completed" : "in_progress",
						head_sha: fault(9) ? "b".repeat(40) : SHA,
						repository: {
							id: fault(10) ? 102 : 101,
							private: true,
							owner: { type: "Organization" },
						},
						head_repository: { id: fault(11) ? 202 : 101 },
					});
				},
			},
			{
				async read(account) {
					assert.equal(account, "account-a");
					reads++;
					return { body, version: "1" };
				},
				async write() {
					throw Error("routing changed provider settings");
				},
			},
			async () => configuration,
		);
		const allowed = mask === 0 || (event === "pull_request" && mask === 512);
		assert.equal(
			response.status,
			allowed ? 200 : fault(0) ? 401 : 403,
			event + " faults=" + mask,
		);
		assert.equal(reads, Number(allowed));
		if (allowed) {
			assert.equal((await response.json()).runner, entry.runsOn[0]);
			approved++;
		}
		checked++;
	}
}
console.log("PASS", checked, "workflow bindings with", approved, "acceptances");
