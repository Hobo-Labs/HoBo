import { expect, it, vi } from "vitest";
import {
	type ProviderOffer,
	type ProviderTarget,
	selectProviders,
} from "../src/mcp-provider-host.js";
import {
	type RecoveryProviders,
	receiptDelivery,
} from "../src/owner-receipt-fallback.js";

const revision = "a".repeat(40);
const yard = { project: "hobo-ci", repository: "Hobo-Labs/HoBo" };
const binding = {
	kind: "bitwarden-oidc",
	endpoint: "https://reader.example.com",
	vercelTeamId: "team_example",
	vercelTeamSlug: "example",
	vercelProjectId: "prj_example",
	vercelProjectName: yard.project,
	environment: "production",
} as const;
function fixture(mode: string) {
	const controller = new AbortController();
	const write = vi.fn(async () => {
		throw Error("unexpected write");
	});
	const readBitwardenRelay = vi.fn(async () => {
		if (mode === "late") current = Symbol();
		return {};
	});
	const sent: string[] = [];
	const sid = Symbol();
	let current = sid;
	let endpoint: string =
		mode === "endpoint" ? "https://other.example.com" : binding.endpoint;
	const store = {
		read: async () => JSON.stringify({ ...binding, endpoint }),
		readBitwardenRelay,
		pinBitwardenDeployment: async () => {},
		sessionId: () => (mode === "anonymous" ? undefined : current),
		write,
	};
	const offers: ProviderOffer[] = [];
	for (const kind of ["store", "github", "credential"] as const) {
		if (mode === kind) continue;
		offers.push({
			kind,
			name: kind,
			source: mode === "raw" ? "token" : "session",
			probe: async (target) => ({
				...target,
				team: binding.vercelTeamId,
				projectId: mode === "wrong" ? "prj_other" : binding.vercelProjectId,
				account:
					mode === "different-reader" && target.environment === "production"
						? "other"
						: "owner",
				revision: "v1",
			}),
			bind: async () => {
				switch (kind) {
					case "store":
						return {
							kind,
							store:
								mode === "no pin"
									? {
											read: store.read,
											sessionId: store.sessionId,
											readBitwardenRelay,
											write,
										}
									: store,
						};
					case "github":
						return { kind, check: async () => mode !== "refused" };
					case "credential":
						return {
							kind,
							credentials: {
								resolve: async () => {
									throw Error("no raw credential required");
								},
							},
						};
				}
			},
		});
	}
	let isolationChecks = 0;
	const host: RecoveryProviders = {
		isIsolated: async (_target, id) =>
			id === sid &&
			mode !== "overlap" &&
			(mode !== "lost-isolation" || ++isolationChecks < 3),
		projectDir: process.cwd(),
		discover: vi.fn(async () => offers),
	};
	const answers = [...Array(2)].flatMap(() => [
		"store",
		"allow",
		"github",
		"allow",
		"credential",
		"allow",
	]);
	const pauses: unknown[] = [];
	let accessStillLive: (() => Promise<boolean>) | undefined;
	const run = () =>
		receiptDelivery(
			{ providers: host, binding },
			revision,
			async (_method, params) => {
				if ("paused" in params) {
					pauses.push(params);
					return { action: "cancel" };
				}
				if ("ownerFallback" in params)
					return {
						action: "accept",
						content: { approved: mode !== "declined" },
					};
				return {
					action: "accept",
					content: {
						choice: mode === "native" ? "native" : (answers.shift() ?? ""),
					},
				};
			},
			controller.signal,
			vi.fn(),
			async () => {},
			async (target) => {
				if (mode === "unverified")
					return {
						ok: true,
						tool: "ci",
						code: "HOBO_CI_DEPLOYED",
						status: "ok",
						output: {
							data: {
								delivery: { buildId: "bogus", node: target, state: "PROMOTED" },
							},
						},
					};
				const request: ProviderTarget = {
					provider: "vercel",
					operation: "deploy",
					environment: target,
					revisionId: mode === "stale" ? "b".repeat(40) : revision,
					...yard,
				};
				const access = await selectProviders(process.cwd(), request);
				if ("code" in access)
					return {
						ok: false,
						tool: "ci",
						code: access.code,
						status: "failed",
						output: {},
					};
				accessStillLive = access.recheck;
				await access.store?.readBitwardenRelay?.();
				if (mode === "changed") current = Symbol();
				if (mode === "cancelled") controller.abort();
				if (!access.recheck || !(await access.recheck()))
					throw Error("connection invalid");
				if (mode === "store-write")
					await access.store?.write("should not happen");
				sent.push(target);
				if (mode === "moved") current = Symbol();
				if (mode === "swapped") endpoint = "https://other.example.com";
				return {
					ok: true,
					tool: "ci",
					status: "ok",
					code: "HOBO_CI_DEPLOYED",
					output: {
						data: {
							delivery: {
								node: target,
								state: "PROMOTED",
								buildId: mode === "other-build" ? target : "same",
							},
						},
					},
				};
			},
		);
	return {
		host,
		run,
		write,
		sent,
		pauses,
		stillLive: () => accessStillLive?.(),
	};
}
it("keeps the original write on hold and uses only independently approved providers for both targets", async () => {
	const { run, sent, write, stillLive } = fixture("verified");
	expect(await run()).toHaveLength(2);
	expect(sent).toEqual(["preview", "production"]);
	expect(await stillLive()).toBe(false);
	expect(write).not.toHaveBeenCalled();
});
it.each([
	"store",
	"github",
	"credential",
	"no pin",
	"refused",
	"wrong",
	"declined",
	"native",
	"stale",
	"changed",
	"cancelled",
	"store-write",
	"unverified",
	"overlap",
	"lost-isolation",
	"anonymous",
	"raw",
	"different-reader",
	"late",
	"endpoint",
	"moved",
	"swapped",
	"other-build",
])("stops independent delivery on %s", async (mode) => {
	const { run, sent, write, host, pauses } = fixture(mode);
	await expect(run()).rejects.toThrow();
	expect(sent).toEqual(
		mode === "other-build"
			? ["preview", "production"]
			: mode === "swapped" || mode === "moved" || mode === "different-reader"
				? ["preview"]
				: [],
	);
	if (mode === "store")
		expect(pauses).toMatchObject([
			{ retry: true, code: "HOBO_OWNER_INDEPENDENT_UNAVAILABLE" },
		]);
	if (mode === "unverified" || mode === "other-build")
		expect(pauses).toMatchObject([{ retry: false }]);
	if (mode === "declined") expect(host.discover).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
});
