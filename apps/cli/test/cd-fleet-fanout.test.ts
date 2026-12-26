import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { camp } from "@hobo/camps";
import {
	type CampId,
	FanoutState,
	PromotionState,
	ReconcileStatus,
} from "@hobo/cd-core";
import type { FanoutCostAuthority } from "@hobo/cd-core/compose";
import { junction } from "@hobo/junctions";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import * as Layer from "effect/Layer";
import { expect, it, onTestFinished, vi } from "vitest";
import { packageApplication } from "../src/cd-application.js";
import * as modules from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { startCdServer } from "../src/cd-serve.js";
import { openCdStore } from "../src/cd-store.js";
import { campIdOf } from "../src/cd-topology.js";
import type { YardObservation } from "../src/cd-yard-contract.js";

const tenant = "acme";
const station = "team";
const bindle = "shop";
const productId = "jade.container/v1";
const stage = campIdOf("north", "staging");
const fleet = [
	campIdOf("south", "production"),
	campIdOf("west", "production"),
] as const;
const camps = [stage, ...fleet];
const strategy = "ROLLOUT_STRATEGY_ALL_AT_ONCE";
const verification = {
	windowMs: "1000",
	requiredObservations: 1,
	failOnNoData: true,
	suites: [{ suite: "hobo:observed-revision" }],
};
const delivery = {
	rails: [
		{
			id: "fleet",
			name: "fleet",
			version: "1",
			stationId: "",
			approvedProviders: ["jade"],
			delivery: { campSets: ["shops"] },
			metadata: { definedBy: "test" },
		},
	],
	campSets: [{ name: "shops", campIds: fleet }],
	placements: [
		{
			schemaVersion: "hobo.cd.placement/v1",
			name: "shops",
			campSets: ["shops"],
			tolerations: [
				{ key: "hobo.cd/unreachable", effect: "TAINT_EFFECT_NO_PLACE" },
			],
		},
	],
	pipelines: [
		{
			schemaVersion: "hobo.cd.pipeline/v1",
			name: "shop",
			bindle,
			nodes: [
				{
					name: "staging",
					campIds: [stage],
					fromSources: ["origin:manifest"],
					strategy,
					verification,
				},
				{
					name: "production",
					placement: "shops",
					fromNodes: ["staging"],
					autoPromotion: "AUTO_PROMOTION_NEWEST",
					strategy,
					verification,
					fanout: {
						strategy: "FANOUT_STRATEGY_PROGRESSIVE_PER_GROUP",
						maxConcurrency: 1,
						minSuccessMs: "1000",
					},
				},
			],
		},
	],
};

async function openFleet(fanoutCost?: FanoutCostAuthority) {
	const home = await mkdtemp(join(tmpdir(), "cd-fleet-"));
	const serving = new Map<string, YardObservation>();
	const yards = camps.map((id) => {
		const [name = "", environment = ""] = id.split("/");
		return registerProviderYard(
			yard(name, {
				provider: "jade",
				regions: ["local"],
				camps: [camp(environment)],
				bindings: [
					{
						profile: "runtime.container/v1",
						productId,
						properties: { resource: name },
					},
				],
			}),
			{
				providers: () => Layer.empty,
				mappings: {
					container: {
						build: () => {
							throw new Error("Package builds are forbidden");
						},
					},
				},
			},
		);
	});
	const load = vi
		.spyOn(modules, "defaultModuleImporter")
		.mockImplementation(async () => ({
			...delivery,
			station: defineStation(station, { yards, isolation: { tenant } }),
			junctions: [junction("mesh", { yards })],
			deliveries: yards.map((destination) => ({
				yard: destination,
				productId,
				mode: "prebuilt",
				kinds: ["oci"],
				prepare: ({ artifactDigest }: { artifactDigest: string }) => ({
					observe: async () => serving.get(destination.name),
					apply: async () => {
						serving.set(destination.name, {
							physicalId: destination.name,
							artifactDigest,
							ready: true,
						});
						return destination.name;
					},
				}),
			})),
			...(fanoutCost && { fanoutCost }),
		}));
	let now = Date.UTC(2026, 10, 12);
	const targets = join(home, "destinations.json");
	const opened = await openCdRuntime({
		env: {
			HOBO_TENANT: tenant,
			HOBO_STATION: station,
			HOBO_CD_APPLICATION_TARGETS: targets,
		},
		home,
		cwd: home,
		topologyFiles: ["delivery.ts"],
		simulate: false,
		openStore: (_selection, clock) => openCdStore({ backend: "memory" }, clock),
		now: () => now,
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { host, cd, ctx, close, conductor } = opened.value;
	onTestFinished(async () => {
		await close();
		load.mockRestore();
		await rm(home, { recursive: true, force: true });
	});
	const run = async (args: string[], flags: Record<string, string>) => {
		const result = await runCdDeploySubcommand(host, args, {
			format: "json",
			...flags,
		});
		expect(result.ok, JSON.stringify(result)).toBe(true);
	};
	const builds: string[] = [];
	const record = async (version: string) => {
		const entry = "image.ref";
		await writeFile(
			join(home, entry),
			`registry.example.test/shop@sha256:${version.repeat(64)}`,
		);
		const manifest = await packageApplication(
			{
				schemaVersion: "hobo.application/v1",
				kind: "oci",
				bindle,
				entry,
				version,
				platform: "linux",
				arch: "x64",
				files: [entry],
			},
			join(home, "shop.json"),
			cd,
			ctx,
		);
		const recorded = await cd.ingest.manifest({ manifest }, ctx);
		if (!recorded.ok) throw new Error(JSON.stringify(recorded.reasons));
		builds.push(recorded.value.buildId);
		await writeFile(
			targets,
			JSON.stringify(
				camps.map((id) => ({
					tenant,
					bindle,
					camp: id,
					allowed: builds,
					delivery: {
						type: "yard",
						station,
						junction: "mesh",
						yard: id.split("/")[0],
					},
				})),
			),
			{ mode: 0o600 },
		);
		return recorded.value;
	};
	const reconciler = conductor(camps);
	const pass = async () => {
		for (const id of camps) {
			if (!(await cd.desired.current(id))) continue;
			const report = await reconciler.reconcileOnce(id, ctx);
			expect(
				ReconcileStatus[report.status],
				JSON.stringify(report.reasons),
			).toBe("CONVERGED");
		}
		await cd.inventory.tick(ctx);
		await cd.pipelines.tick(ctx);
		await cd.fanout.tick(ctx);
		await cd.promotions.tick(ctx);
		await cd.rollouts.tick(ctx);
		await cd.verification.tick(ctx);
		now += 2_000;
	};
	const until = async (what: string, reached: () => Promise<boolean>) => {
		for (let n = 0; n < 40; n++) {
			if (await reached()) return;
			await pass();
		}
		throw new Error(`The fleet never reached: ${what}`);
	};
	const promote = (alias: string, target: CampId, node: string) =>
		run(["promote", alias], { camp: target, pipeline: "shop", node });
	await writeFile(
		join(home, "delivery.mjs"),
		`export const { campSets, placements, pipelines } = ${JSON.stringify(delivery)};
export const fanoutCost = { quote: async () => 1, budget: async () => undefined };`,
	);
	await run(["pipeline", "apply"], { file: "delivery.mjs" });
	const first = await record("1");
	await promote(first.alias, stage, "staging");
	const node = { pipeline: "shop", node: "production" };
	const digest = (version: string) => `sha256:${version.repeat(64)}`;
	const versions = () =>
		camps.map((id) => serving.get(id.split("/")[0] ?? "")?.artifactDigest);
	const shop = {
		cd,
		digest,
		host,
		node,
		pass,
		runtime: opened.value,
		versions,
	};
	if (!fanoutCost)
		return { ...shop, seen: new Set<string>(), settle: async () => undefined };
	await until(
		"a deferred first fan-out",
		async () => (await cd.fanout.list(node))[0]?.deferred.length === 2,
	);
	for (const id of fleet) await promote(first.alias, id, "production");
	await until("both Camps promoted", async () => {
		const all = await cd.promotions.list({});
		return (
			all.filter(({ state }) => state === PromotionState.PROMOTED).length === 3
		);
	});
	expect(versions()).toEqual([digest("1"), digest("1"), digest("1")]);
	const second = await record("2");
	await promote(second.alias, stage, "staging");
	const seen = new Set<string>();
	const settle = async (state: FanoutState) => {
		const rollout = async () =>
			(await cd.fanout.list(node)).find(
				({ buildId }) => buildId === second.buildId,
			);
		await until(`fan-out ${FanoutState[state]}`, async () => {
			seen.add(JSON.stringify(versions()));
			return (await rollout())?.state === state;
		});
		return rollout();
	};
	return { ...shop, seen, settle };
}

it("starts a pipeline's fleet fan-out from the delivery module and moves one Camp at a time", async () => {
	const asked: string[] = [];
	const { digest, seen, settle } = await openFleet({
		quote: async ({ campId }) => {
			asked.push(campId);
			return 1;
		},
		budget: async (id) => (id === station ? { limit: 2, used: 0 } : undefined),
	});
	const completed = await settle(FanoutState.COMPLETED);
	const [one, two] = [digest("1"), digest("2")];
	expect([...seen]).toEqual(
		[
			[one, one, one],
			[two, one, one],
			[two, two, one],
			[two, two, two],
		].map((state) => JSON.stringify(state)),
	);
	expect(completed?.succeeded).toEqual([...fleet]);
	expect(new Set(asked)).toEqual(new Set(fleet));
});

it.each([
	[
		"figures that cannot be read",
		{
			quote: async () => 1,
			budget: async () => {
				throw new Error("billing is down");
			},
		},
	],
	[
		"an invalid quote",
		{
			quote: async () => Number.NaN,
			budget: async () => ({ limit: 2, used: 0 }),
		},
	],
	[
		"an exhausted budget",
		{ quote: async () => 1, budget: async () => ({ limit: 2, used: 1 }) },
	],
	[
		"an invalid entitlement",
		{
			quote: async () => 1,
			budget: async () => ({ limit: 2, used: 0 }),
			entitlement: async () => -1,
		},
	],
])(
	"halts the fan-out before any fleet Camp changes with %s",
	async (_name, cost) => {
		const { digest, settle, versions } = await openFleet(cost);
		await settle(FanoutState.HALTED);
		expect(versions()).toEqual([digest("2"), digest("1"), digest("1")]);
	},
);

it("starts no fan-out without cost figures, and names the export to add", async () => {
	const { cd, digest, host, node, pass, runtime, versions } = await openFleet();
	for (let n = 0; n < 10; n++) await pass();
	expect(versions()).toEqual([digest("1"), undefined, undefined]);
	expect(await cd.fanout.list(node)).toEqual([]);
	const refused = await runCdDeploySubcommand(
		host,
		["promote", "origin", "local-build"],
		{ format: "json", ...node },
	);
	expect(refused).toMatchObject({
		ok: false,
		data: {
			reasons: [
				{
					code: "fanout-cost-missing",
					remediation: expect.stringContaining("Export fanoutCost"),
				},
			],
		},
	});
	const logged: string[] = [];
	const server = await startCdServer({
		runtime: { ...runtime, close: async () => {} },
		host: "127.0.0.1",
		port: 0,
		log: (line) => logged.push(line),
	});
	await server.close();
	expect(logged.join("\n")).toContain("no fan-out starts for shop/production");
});
