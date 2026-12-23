import { cp, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import type { BindleRequirements } from "@hobo/bindles";
import type { AlchemyPrimitiveMapper } from "@hobo/iac-alchemy";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { beforeEach, expect, it, vi } from "vitest";
import {
	checkoutApplication,
	checkoutRevision,
} from "../checkout/application.js";
import station from "../checkout.station.js";
import { applyCheckout, cleanupCheckout } from "../checkout-live.js";
import {
	type CheckoutLiveHost,
	type CheckoutLiveReport,
	runCheckoutLive,
} from "../checkout-live-command.js";
import { teamCheckout } from "./fixtures/team-yard.js";

type RemoteService = Resource<
	"Test.RemoteService",
	{ applicationName: string },
	{ url: string; serviceName: string; token: Redacted.Redacted<string> }
>;
const RemoteService = Resource<RemoteService>("Test.RemoteService");

type Entrypoint = NonNullable<
	ReturnType<typeof checkoutApplication.entrypoint>
>;
let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "hobo-checkout-live-"));
	vi.stubEnv("ALCHEMY_HOME", join(root, "home"));
	return async () => {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	};
});

function remoteHosts() {
	const entrypoint = checkoutApplication.entrypoint("web");
	if (!entrypoint) throw new Error("The checkout needs a web entrypoint");
	const handle = entrypoint();
	const services = new Map<string, string>();
	const created: string[] = [];
	const tokens: string[] = [];
	const faults = {
		refuse: "",
		keep: "",
		region: "us-east-1",
		created: async (_name: string) => {},
	};
	const environment = () =>
		Layer.succeed(
			AWSEnvironment,
			Effect.succeed({
				accountId: "account",
				region: faults.region,
				credentials: Effect.die("The test provider has no credentials"),
			}),
		);
	const host = (name: string, monthlyEstimate: number) => {
		const hostname = `${name.toLowerCase()}.example.test`;
		return configureYard({
			name,
			properties: { monthlyEstimate },
			mappings: {
				web: {
					...teamCheckout.mappings.web,
					resourceTypes: [RemoteService.Type],
					build: (input) =>
						Effect.gen(function* () {
							const service = yield* RemoteService(input.declaration.name, {
								applicationName: input.bindleName,
							});
							return {
								primary: service,
								resources: [service],
								boundEntrypoint: entrypoint,
								boundDependencies: [],
							};
						}),
				} satisfies AlchemyPrimitiveMapper<
					Entrypoint,
					BindleRequirements,
					Provider.Provider<RemoteService>
				>,
			},
			providers: () =>
				Layer.merge(
					environment(),
					Provider.succeed(RemoteService, {
						read: ({ instanceId }) =>
							Effect.sync(() =>
								services.has(instanceId)
									? {
											url: `https://${hostname}`,
											serviceName: `service-${instanceId}`,
											token: Redacted.make("provider-token"),
										}
									: undefined,
							),
						reconcile: ({ instanceId }) =>
							Effect.gen(function* () {
								tokens.push(
									yield* Config.String("CHECKOUT_TOKEN").pipe(
										Effect.orElseSucceed(() => "missing"),
									),
								);
								if (faults.refuse === name)
									return yield* Effect.die(
										new Error(`secret detail from ${hostname}`),
									);
								services.set(instanceId, hostname);
								created.push(name);
								yield* Effect.promise(() => faults.created(name));
								return {
									url: `https://${hostname}`,
									serviceName: `service-${instanceId}`,
									token: Redacted.make("provider-token"),
								};
							}),
						delete: ({ instanceId, output }) =>
							Effect.sync(() => {
								expect(Redacted.value(output.token)).toBe("provider-token");
								if (faults.keep !== name) services.delete(instanceId);
							}),
					}),
				),
		});
	};
	const requests: string[] = [];
	const request: typeof fetch = async (target, init) => {
		const url = new URL(String(target));
		const method = init?.method ?? "GET";
		requests.push(`${method} ${url.hostname}${url.pathname}`);
		if (![...services.values()].includes(url.hostname))
			throw new Error("Connection refused");
		return handle(new Request(url, { method }), url.hostname);
	};
	return {
		yards: [host("First", 8), host("Second", 3)],
		services,
		created,
		tokens,
		faults,
		requests,
		request,
	};
}

const terms = {
	allowanceMicros: 11_000_000,
	lifetimeMs: 60 * 60 * 1000,
	now: () => new Date("2026-01-01T00:00:00.000Z"),
	pause: async () => {},
};
const readLedger = async (directory: string) =>
	JSON.parse(await readFile(join(directory, "checkout-teardown.json"), "utf8"));

function commandHost(entries: Readonly<Record<string, string>> = {}) {
	const reports: CheckoutLiveReport[] = [];
	return {
		reports,
		repository: "/repository",
		resolveEntries: vi.fn<CheckoutLiveHost["resolveEntries"]>(
			async () => new Map(Object.entries(entries)),
		),
		commit: () => "abc",
		print: (report: CheckoutLiveReport) => reports.push(report),
		apply: vi.fn<typeof applyCheckout>(),
		cleanup: vi.fn<typeof cleanupCheckout>(),
	};
}

it("skips without opting in or without credentials and creates nothing", async () => {
	const closed = commandHost();
	expect(await runCheckoutLive(["apply"], closed)).toBe(0);
	expect(await runCheckoutLive(["cleanup"], closed)).toBe(1);
	expect(closed.resolveEntries).not.toHaveBeenCalled();

	const live = [
		"--live",
		`--state-dir=${join(root, "state")}`,
		"--aws-region=us-east-1",
		"--allowance-usd=11",
	];
	const partial = commandHost({ AWS_ACCESS_KEY_ID: "id" });
	expect(await runCheckoutLive(["apply", ...live], partial)).toBe(0);
	expect(partial.reports).toMatchObject([
		{
			status: "skipped",
			reason: "credentials-missing",
			missing: [
				"AWS_SECRET_ACCESS_KEY",
				"CLOUDFLARE_ACCOUNT_ID",
				"CLOUDFLARE_API_TOKEN",
			],
			provisioned: 0,
		},
	]);
	await expect(
		runCheckoutLive(
			["apply", ...live, "--state-dir=/repository/state"],
			partial,
		),
	).rejects.toThrow("outside the repository");
	expect(closed.apply).not.toHaveBeenCalled();
	expect(partial.apply).not.toHaveBeenCalled();
	expect(await readdir(root)).toEqual([]);
});

it("probes both hosts at one revision, then verifies removal twice", async () => {
	const hosts = remoteHosts();
	const directory = join(root, "state");
	vi.stubEnv("CHECKOUT_TOKEN", "from-the-shell");
	const applied = await applyCheckout({
		...terms,
		directory,
		yards: hosts.yards,
		secrets: { CHECKOUT_TOKEN: "from-the-owner-store" },
		request: hosts.request,
	});
	expect(hosts.tokens).toEqual([
		"from-the-owner-store",
		"from-the-owner-store",
	]);
	expect(applied).toMatchObject({
		execution: "emulated",
		status: "passed",
		revision: checkoutRevision,
		expiresAt: "2026-01-01T01:00:00.000Z",
		budget: { reservedMicros: 11_000_000, status: "held" },
		targets: ["First", "Second"].map((yard) => ({
			yard,
			state: "teardown-pending",
			observedMicros: null,
			checks: {
				contract: { head: true, method: true, path: true },
				probes: 20,
				passed: 20,
				revisions: [checkoutRevision],
			},
		})),
	});
	for (const name of ["first", "second"])
		expect(
			hosts.requests.filter(
				(line) => line === `GET ${name}.example.test/checkout`,
			),
		).toHaveLength(20);
	const ledger = await readLedger(directory);
	expect(
		ledger.targets.flatMap(
			({ resources }: { resources: { ids: string[] }[] }) =>
				resources.flatMap(({ ids }) => ids),
		),
	).toEqual([...hosts.services.keys()].map((id) => `service-${id}`));

	const cleanup = (observedMicros?: Record<string, number>) =>
		cleanupCheckout({
			...terms,
			directory,
			yards: hosts.yards,
			...(observedMicros && { observedMicros }),
		});
	const first = await cleanup();
	expect(hosts.services.size).toBe(0);
	expect(first).toMatchObject({
		status: "passed",
		budget: { status: "held" },
		targets: [{ outcome: "absent" }, { outcome: "absent" }],
	});
	expect(first.remaining.map(({ yard, reason }) => [yard, reason])).toEqual([
		["Second", "Usage before teardown has no observed bill yet"],
		["First", "Usage before teardown has no observed bill yet"],
	]);
	expect(await cleanup({ First: 1200, Second: 0 })).toMatchObject({
		status: "passed",
		budget: { status: "settled" },
		targets: [
			{ outcome: "absent", observedMicros: 1200 },
			{ outcome: "absent", observedMicros: 0 },
		],
		remaining: [],
	});

	for (const name of ["apply", "cleanup"]) {
		const path = join(directory, `checkout-${name}-evidence.json`);
		expect((await stat(path)).mode & 0o077).toBe(0);
		expect(await readFile(path, "utf8")).not.toMatch(
			/example\.test|service-|owner-store|provider-token/u,
		);
	}
});

it("fails when an endpoint serves another revision", async () => {
	const hosts = remoteHosts();
	const applied = await applyCheckout({
		...terms,
		directory: join(root, "state"),
		yards: hosts.yards,
		request: async (target, init) => {
			const response = await hosts.request(target, init);
			if (String(target).includes("second"))
				response.headers.set("x-checkout-revision", "older");
			return response;
		},
	});
	expect(applied).toMatchObject({
		status: "failed",
		failure: { yard: "Second", step: "probe", code: "ContractMismatch" },
		targets: [
			{ checks: { passed: 20 } },
			{ checks: { passed: 0, revisions: ["unexpected"] } },
		],
	});
});

it("refuses an allowance below the reservation and unrecorded live runs", async () => {
	const hosts = remoteHosts();
	const directory = join(root, "state");
	await expect(
		applyCheckout({
			...terms,
			directory,
			yards: hosts.yards,
			allowanceMicros: 10_999_999,
		}),
	).rejects.toThrow("11 USD");
	await expect(applyCheckout({ ...terms, directory })).rejects.toThrow(
		"provider credentials",
	);
	await expect(
		applyCheckout({
			...terms,
			directory,
			yards: [...station.yards.slice(0, 1), ...hosts.yards],
			secrets: { CHECKOUT_TOKEN: "token" },
		}),
	).rejects.toThrow("only the checkout Station's Yards");
	expect(hosts.created).toEqual([]);
	expect(await readdir(root)).not.toContain("state");
});

it("keeps a recoverable record when the second host fails", async () => {
	const hosts = remoteHosts();
	const directory = join(root, "state");
	hosts.faults.refuse = "Second";
	const applied = await applyCheckout({
		...terms,
		directory,
		yards: hosts.yards,
		request: hosts.request,
	});
	expect(applied).toMatchObject({
		status: "failed",
		failure: { yard: "Second", step: "apply" },
	});
	expect(JSON.stringify(applied)).not.toContain("secret detail");
	expect(hosts.services.size).toBe(1);
	expect(hosts.requests).toEqual([]);
	expect(await readLedger(directory)).toMatchObject({
		targets: [
			{ yard: "First", state: "teardown-pending" },
			{ yard: "Second", state: "apply-pending" },
		],
	});
	await expect(
		applyCheckout({ ...terms, directory, yards: hosts.yards }),
	).rejects.toThrow("EEXIST");
	await rm(join(directory, "state"), { recursive: true });
	for (let run = 0; run < 2; run++)
		expect(
			await cleanupCheckout({ ...terms, directory, yards: hosts.yards }),
		).toMatchObject({
			status: "passed",
			targets: [{ outcome: "absent" }, { outcome: "absent" }],
		});
	expect(hosts.services.size).toBe(0);
});

it("recovers a host created just before a crash", async () => {
	const hosts = remoteHosts();
	const crashed = join(root, "crashed");
	const directory = join(root, "state");
	hosts.faults.created = async (name) => {
		if (name === "First") await cp(directory, crashed, { recursive: true });
	};
	await applyCheckout({
		...terms,
		directory,
		yards: hosts.yards.slice(0, 1),
		request: hosts.request,
	});
	expect(hosts.services.size).toBe(1);
	expect(await readLedger(crashed)).toMatchObject({
		targets: [{ state: "apply-pending", endpoint: null, resources: [] }],
	});
	for (let run = 0; run < 2; run++)
		expect(
			await cleanupCheckout({
				...terms,
				directory: crashed,
				yards: hosts.yards,
			}),
		).toMatchObject({ status: "passed", targets: [{ outcome: "absent" }] });
	expect(hosts.services.size).toBe(0);
});

it("itemizes a resource the provider still returns and finishes on retry", async () => {
	const hosts = remoteHosts();
	const directory = join(root, "state");
	await applyCheckout({
		...terms,
		directory,
		yards: hosts.yards,
		request: hosts.request,
	});
	hosts.faults.keep = "First";
	const blocked = await cleanupCheckout({
		...terms,
		directory,
		yards: hosts.yards,
		observedMicros: { First: 5, Second: 5 },
	});
	expect(blocked).toMatchObject({
		status: "failed",
		budget: { status: "held" },
		targets: [
			{ state: "teardown-pending", outcome: "unresolved" },
			{ outcome: "absent" },
		],
		remaining: [{ yard: "First", reason: "The provider still returns it" }],
	});
	hosts.faults.keep = "";
	expect(
		await cleanupCheckout({ ...terms, directory, yards: hosts.yards }),
	).toMatchObject({ status: "passed", remaining: [] });
	expect(hosts.services.size).toBe(0);
});

it("refuses cleanup elsewhere or without an inventory and stays retryable", async () => {
	const hosts = remoteHosts();
	const directory = join(root, "state");
	const crashed = join(root, "crashed");
	hosts.faults.created = async () => {
		await cp(directory, crashed, { recursive: true });
		await rm(join(crashed, "state"), { recursive: true });
	};
	await applyCheckout({
		...terms,
		directory,
		yards: hosts.yards.slice(0, 1),
		request: hosts.request,
	});
	const cleanup = (from: string) =>
		cleanupCheckout({ ...terms, directory: from, yards: hosts.yards });
	expect(await cleanup(crashed)).toMatchObject({
		status: "failed",
		targets: [{ state: "apply-pending", outcome: "unresolved" }],
		remaining: [{ reason: "The target could not be inventoried" }],
	});
	hosts.faults.region = "us-west-2";
	expect(await cleanup(directory)).toMatchObject({
		status: "failed",
		targets: [{ state: "teardown-pending", outcome: "unresolved" }],
	});
	expect(hosts.services.size).toBe(1);
	hosts.faults.region = "us-east-1";
	expect(await cleanup(directory)).toMatchObject({ status: "passed" });
	expect(hosts.services.size).toBe(0);
});
