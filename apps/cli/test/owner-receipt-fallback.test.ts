import { StoreOperationUncertainError } from "@hobo/ci-cli";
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
import { ownerTarget } from "./fixtures/owner-app.js";
import { readyRelay } from "./fixtures/owner-mcp.js";
import { relaySettings } from "./fixtures/owner-relay-settings.js";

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
function fixture(mode: string, monitor = false) {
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
	const settings = relaySettings(ownerTarget.origin);
	const values = new Map(Object.entries(settings));
	let isolated = true;
	const read = vi.fn(async (key: string) => {
		if (key === "HOBO_CI_ACCOUNT_TOKEN") {
			if (mode === "monitor disconnected") current = Symbol();
			if (mode === "monitor overlap") isolated = false;
			if (mode === "monitor rebound") endpoint = "https://other.example.com";
			if (mode === "monitor cancelled") controller.abort();
		}
		return values.get(key);
	});
	const fetch = vi.fn(readyRelay);
	if (mode === "monitor response overlap")
		fetch.mockImplementationOnce(async () => {
			isolated = false;
			return new Response(null, { status: 503 });
		});
	if (mode === "monitor retry")
		fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
	const report = vi.fn();
	const prompts: unknown[] = [];
	const monitoring: RecoveryProviders["monitoring"] = {
		accountId: settings.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
		installationId: mode === "monitor foreign" ? 91 : 10,
		sessions: {
			entries: () => ({
				...store,
				async read() {
					if (mode === "monitor receipt")
						throw new StoreOperationUncertainError();
					return store.read();
				},
			}),
			relaySetup: () => ({ read, deposit: write }),
		},
	};
	const base: RecoveryProviders = {
		isIsolated: async (_target, id) =>
			isolated &&
			id === sid &&
			mode !== "overlap" &&
			(mode !== "lost-isolation" || ++isolationChecks < 3),
		projectDir: process.cwd(),
		discover: vi.fn(async () => offers),
	};
	let registration = monitoring;
	const host = monitor
		? {
				...base,
				get monitoring() {
					return registration;
				},
			}
		: base;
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
				prompts.push(params);
				if ("recovery" in params && !("paused" in params))
					return { action: mode === "monitor retry" ? "accept" : "cancel" };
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
			report,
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
				if (mode === "monitor replaced" && target === "production")
					registration = { ...monitoring };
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
			undefined,
			{ target: async () => ({ origin: ownerTarget.origin, ...yard }), fetch },
		);
	return {
		read,
		fetch,
		report,
		prompts,
		settings,
		host,
		run,
		write,
		sent,
		pauses,
		stillLive: () => accessStillLive?.(),
	};
}
it("keeps the original write on hold and uses only independently approved providers for both targets", async () => {
	const { run, sent, write, stillLive, fetch, report } = fixture("verified");
	expect(await run()).toHaveLength(2);
	expect(sent).toEqual(["preview", "production"]);
	expect(await stillLive()).toBe(false);
	expect(fetch).not.toHaveBeenCalled();
	expect(report).not.toHaveBeenCalledWith(
		"completed",
		"HOBO_CI_MCP_READY_STATELESS",
	);
	expect(write).not.toHaveBeenCalled();
});
it("stops before dispatch if the reviewed monitor changes before promotion", async () => {
	const { run, sent, read, fetch, write } = fixture("monitor replaced", true);
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_DELIVERY_UNCERTAIN",
	});
	expect(sent).toEqual(["preview"]);
	expect(read).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
});
it("rechecks authenticated MCP after independent promotion without repeating either deployment", async () => {
	const {
		run,
		sent,
		write,
		read,
		fetch,
		report,
		prompts,
		settings,
		stillLive,
	} = fixture("monitor retry", true);
	expect(await run()).toHaveLength(2);
	expect(sent).toEqual(["preview", "production"]);
	expect(await stillLive()).toBe(false);
	expect(report).toHaveBeenCalledWith("paused", "HOBO_OWNER_MCP_UNVERIFIED");
	expect(report).toHaveBeenLastCalledWith(
		"completed",
		"HOBO_CI_MCP_READY_STATELESS",
	);
	expect(
		fetch.mock.calls.filter(([url]) => String(url).endsWith("/healthz")),
	).toHaveLength(4);
	expect(read.mock.calls.map(([key]) => key)).toEqual([
		"HOBO_CI_PUBLIC_URL",
		"HOBO_CI_BOOTSTRAP_ACCOUNT_ID",
		"HOBO_CI_CONTROL_TOKENS_JSON",
		"HOBO_CI_ACCOUNT_TOKEN",
	]);
	expect(JSON.stringify(prompts[0])).toContain("read-only MCP");
	expect(JSON.stringify([prompts, report.mock.calls])).not.toContain(
		settings.HOBO_CI_ACCOUNT_TOKEN,
	);
	expect(write).not.toHaveBeenCalled();
});
it.each([
	["other-build", "HOBO_OWNER_DELIVERY_UNCERTAIN"],
	["monitor disconnected", "HOBO_OWNER_SESSION_CHANGED"],
	["monitor overlap", "HOBO_OWNER_SESSION_CHANGED"],
	["monitor response overlap", "HOBO_OWNER_SESSION_CHANGED"],
	["monitor rebound", "HOBO_OWNER_SESSION_CHANGED"],
	["monitor foreign", "HOBO_OWNER_MCP_UNVERIFIED"],
	["monitor receipt", "HOBO_OWNER_STORE_RECEIPT_MISSING"],
	["monitor cancelled", "HOBO_OWNER_CANCELLED"],
])("withholds independent MCP verification for %s", async (mode, code) => {
	const { run, sent, write, fetch, read, report } = fixture(mode, true);
	await expect(run()).rejects.toMatchObject({ code });
	expect(sent).toEqual(["preview", "production"]);
	if (mode === "other-build") expect(read).not.toHaveBeenCalled();
	expect(
		fetch.mock.calls.every(
			([url, init]) =>
				(url === `${ownerTarget.origin}/healthz` ||
					url === `${ownerTarget.origin}/readyz`) &&
				!new Headers(init?.headers).has("authorization"),
		),
	).toBe(true);
	expect(report).not.toHaveBeenCalledWith(
		"completed",
		"HOBO_CI_MCP_READY_STATELESS",
	);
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
