import type {
	CdContext,
	ClusterSyncPort,
	Outcome,
	RunbookExecutor,
} from "@hobo/cd-core";
import { pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import {
	argocdControlPact,
	PACT_TOKEN,
} from "../contracts/consumer/argocd-pact.js";
import { createArgoCdControlClient } from "../src/client.js";
import {
	ARGO_CD_SYNC_RUNBOOK,
	createArgoCdRunbookExecutor,
} from "../src/hook.js";

const REV = "9f8e7d6c5b4a39281706f5e4d3c2b1a098f7e6d5";

const ctx: CdContext = Object.freeze({
	tenant: "t1",
	principal: { kind: "service", id: "test" },
	now: () => 1,
});

describe("createArgoCdRunbookExecutor", () => {
	it.each([
		["the hook strategy", { manual: true }, { strategy: { hook: {} } }],
		["the default strategy", {}, {}],
	] as const)(
		"runs an argocd-sync runbook as the recorded sync with %s",
		async (_label, extra, strategy) => {
			const world = pactBackedTransport(argocdControlPact);
			const client = createArgoCdControlClient(
				{
					apiBaseUrl: "https://argo.example",
					application: "hobo-prod",
					appNamespace: "argocd",
					tokenRef: "owner://ARGO_TOKEN",
				},
				world.transport,
				{ resolve: async () => ({ token: PACT_TOKEN }) },
			);
			const inner: RunbookExecutor = {
				async run(): Promise<Outcome<{ marker: true }>> {
					return { ok: true, value: { marker: true } };
				},
			};
			const result = await createArgoCdRunbookExecutor(inner, client).run(
				{
					path: ARGO_CD_SYNC_RUNBOOK,
					args: {
						application: "hobo-prod",
						appNamespace: "argocd",
						revision: REV,
						...extra,
					},
				},
				ctx,
			);
			expect(result).toEqual({ ok: true, value: { syncRequested: true } });
			expect(world.calls.map((call) => [call.method, call.path])).toEqual([
				["POST", "/api/v1/applications/hobo-prod/sync"],
			]);
			expect(world.calls[0]?.body).toEqual({
				revision: REV,
				prune: false,
				dryRun: false,
				appNamespace: "argocd",
				...strategy,
			});
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
		},
	);

	it.each([
		{ application: "hobo-prod", revision: "abc", appNamespace: 42 },
		{ application: "hobo-prod", revision: "abc", manual: "true" },
		{ application: "..", revision: "abc" },
	])("refuses malformed arguments without requesting a sync", async (args) => {
		let calls = 0;
		const cluster: ClusterSyncPort = {
			target: "cluster",
			async getWorkload() {
				return { ok: true, value: {} };
			},
			async requestSync() {
				calls += 1;
				return { ok: true, value: undefined };
			},
			async observeSync() {
				return { state: "converging", healthy: false, appliedRevision: "" };
			},
		};
		const inner: RunbookExecutor = {
			async run() {
				return { ok: true, value: {} };
			},
		};
		const result = await createArgoCdRunbookExecutor(inner, cluster).run(
			{ path: ARGO_CD_SYNC_RUNBOOK, args },
			ctx,
		);
		expect(result.ok).toBe(false);
		expect(calls).toBe(0);
	});

	it("delegates other runbook paths", async () => {
		const argocd: ClusterSyncPort = Object.freeze({
			target: "argocd:test",
			async getWorkload() {
				return { ok: true, value: {} };
			},
			async requestSync() {
				return { ok: true, value: undefined };
			},
			async observeSync() {
				return {
					state: "converging",
					healthy: false,
					appliedRevision: "",
				};
			},
		});
		const inner: RunbookExecutor = {
			async run(): Promise<Outcome<{ marker: true }>> {
				return { ok: true, value: { marker: true } };
			},
		};
		const runbooks = createArgoCdRunbookExecutor(inner, argocd);
		const result = await runbooks.run({ path: "other/runbook", args: {} }, ctx);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value).toEqual({ marker: true });
	});
});
