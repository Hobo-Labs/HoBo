import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { camp } from "@hobo/camps";
import {
	type CampId,
	CD_DEFAULTS,
	PromotionState,
	ReconcileStatus,
} from "@hobo/cd-core";
import { junction } from "@hobo/junctions";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import * as Layer from "effect/Layer";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	type ApplicationSpec,
	packageApplication,
} from "../src/cd-application.js";
import * as modules from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import type {
	YardDelivery,
	YardObservation,
	YardRelease,
} from "../src/cd-yard-contract.js";
import { yardArtifact } from "../src/cd-yard-release.js";

const stage = campIdOf("north", "staging");
const live = campIdOf("south", "production");
const bindle = "shop";
const tenant = "acme";
const station = "team";
const junctionName = "express";

function image(version: string) {
	return `registry.example.test/shop@sha256:${version.repeat(64)}`;
}

function providers() {
	const build = vi.fn((): never => {
		throw new Error("Package builds are forbidden");
	});
	const observed = new Map<string, YardObservation>();
	const writes: YardRelease[] = [];
	const acknowledge = vi.fn<() => void>();
	function register(name: string, env: string, provider: string): YardDelivery {
		const productId = `${provider}.container/v1`;
		const configured = registerProviderYard(
			yard(name, {
				provider,
				regions: ["local"],
				camps: [camp(env)],
				bindings: [{ profile: "runtime.container/v1", productId }],
			}),
			{ providers: () => Layer.empty, mappings: { container: { build } } },
		);
		return {
			yard: configured,
			mode: "prebuilt",
			productId,
			kinds: ["oci"],
			prepare(release) {
				const physicalId = `${name}-service`;
				return {
					observe: async () => observed.get(release.camp),
					apply: async () => {
						const ref = Buffer.from(release.app.entry).toString();
						writes.push(release);
						observed.set(release.camp, {
							physicalId,
							artifactDigest: ref.slice(ref.indexOf("@") + 1),
							ready: true,
						});
						acknowledge();
						return physicalId;
					},
				};
			},
		};
	}
	const deliveries = [
		register("north", "staging", "jade"),
		register("south", "production", "oak"),
	];
	const yards = deliveries.map((delivery) => delivery.yard);
	const load = vi
		.spyOn(modules, "defaultModuleImporter")
		.mockImplementation(async () => ({
			station: defineStation(station, { yards, isolation: { tenant } }),
			junctions: [junction(junctionName, { yards })],
			deliveries,
		}));
	onTestFinished(() => {
		load.mockRestore();
	});
	return { observed, writes, build, yards, acknowledge };
}

async function record({ host, cd, ctx }: CdRuntime, version: string) {
	const entry = "image.ref";
	await writeFile(join(host.cwd, entry), image(version));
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
		join(host.cwd, "shop.json"),
		cd,
		ctx,
	);
	await rm(join(host.cwd, entry));
	const result = await cd.ingest.manifest({ manifest }, ctx);
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	return result.value;
}

async function promote(
	{ host, cd, ctx }: CdRuntime,
	alias: string,
	target: CampId,
	source?: CampId,
) {
	const result = await runCdDeploySubcommand(host, ["promote", alias], {
		camp: target,
		format: "json",
		...(source && { "source-camp": source }),
	});
	expect(result.ok, JSON.stringify(result)).toBe(true);
	await cd.promotions.tick(ctx);
	await cd.rollouts.tick(ctx);
}

it("promotes retained OCI Freight between registered Yards, rechecks the provider after restart and rolls back without rebuilding", async () => {
	const home = await mkdtemp(join(tmpdir(), "cd-yard-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const { observed, writes, build, yards, acknowledge } = providers();
	const file = join(home, "destinations.json");
	let now = Date.UTC(2026, 10, 12);
	const open = async () => {
		const opened = await openCdRuntime({
			env: {
				HOBO_TENANT: tenant,
				HOBO_STATION: station,
				HOBO_CD_APPLICATION_TARGETS: file,
			},
			home,
			cwd: home,
			topologyFiles: ["station.ts"],
			simulate: false,
			now: () => now,
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		return opened.value;
	};
	let runtime = await open();
	try {
		const one = await record(runtime, "1");
		const two = await record(runtime, "2");
		const allowed = [one.freightId, two.freightId];
		const authorize = (route: string, productId = "oak.container/v1") =>
			writeFile(
				file,
				JSON.stringify([
					{
						tenant,
						bindle,
						camp: stage,
						allowed,
						delivery: {
							type: "yard",
							station,
							junction: junctionName,
							yard: "north",
						},
					},
					{
						tenant,
						bindle,
						camp: live,
						allowed,
						delivery: {
							type: "yard",
							station,
							junction: route,
							yard: "south",
							productId,
						},
					},
				]),
				{ mode: 0o600 },
			);
		let conductor = runtime.conductor([stage, live]);
		const restart = async () => {
			await runtime.close();
			runtime = await open();
			conductor = runtime.conductor([stage, live]);
		};
		const reconcile = async (
			target: CampId,
			status = ReconcileStatus.CONVERGED,
		) => {
			const report = await conductor.reconcileOnce(target, runtime.ctx);
			expect(
				ReconcileStatus[report.status],
				JSON.stringify(report.reasons),
			).toBe(ReconcileStatus[status]);
			if (report.status === ReconcileStatus.CONVERGED) {
				expect(report.resources).toMatchObject([
					{ physicalId: observed.get(target)?.physicalId, healthy: true },
				]);
			}
		};
		const qualify = async (target: CampId) => {
			await reconcile(target);
			await runtime.cd.inventory.tick(runtime.ctx);
			await runtime.cd.rollouts.tick(runtime.ctx);
			now += CD_DEFAULTS.verificationWindowMs;
			await runtime.cd.verification.tick(runtime.ctx);
			await runtime.cd.rollouts.tick(runtime.ctx);
			await runtime.cd.promotions.tick(runtime.ctx);
			const [promotion] = await runtime.cd.promotions.list({ campId: target });
			expect(promotion?.state, JSON.stringify(promotion?.reasons)).toBe(
				PromotionState.PROMOTED,
			);
		};
		await authorize("another-junction");
		await promote(runtime, one.alias, stage);
		await qualify(stage);
		await promote(runtime, one.alias, live, stage);
		await reconcile(live, ReconcileStatus.BLOCKED);
		await authorize(junctionName, "jade.container/v1");
		await reconcile(live, ReconcileStatus.BLOCKED);
		await authorize(junctionName);
		observed.set(live, {
			physicalId: "foreign",
			artifactDigest: `sha256:${"3".repeat(64)}`,
			ready: true,
		});
		await reconcile(live, ReconcileStatus.BLOCKED);
		observed.delete(live);
		expect(writes).toHaveLength(1);
		await qualify(live);
		expect(writes).toHaveLength(2);
		expect(writes[0]?.yard).toBe(yards[0]);
		expect(writes[1]?.yard).toBe(yards[1]);
		for (const release of writes) {
			expect(release).toMatchObject({
				tenant,
				station,
				junction: junctionName,
				freight: one.freightId,
				image: image("1"),
				artifactDigest: `sha256:${"1".repeat(64)}`,
			});
		}
		await restart();
		const deployed = observed.get(live);
		if (!deployed) throw new Error("Missing Yard observation");
		observed.set(live, { ...deployed, physicalId: "unrelated" });
		await reconcile(live, ReconcileStatus.BLOCKED);
		observed.set(live, { ...deployed, ready: false });
		await reconcile(live, ReconcileStatus.CONVERGING);
		observed.set(live, deployed);
		await reconcile(live);
		expect(writes).toHaveLength(2);
		await promote(runtime, two.alias, live);
		acknowledge.mockImplementationOnce(() => {
			throw new Error("Lost provider acknowledgement");
		});
		await reconcile(live, ReconcileStatus.BLOCKED);
		expect(writes).toHaveLength(3);
		await restart();
		const pending = observed.get(live);
		if (!pending) throw new Error("Missing provider update");
		observed.delete(live);
		await reconcile(live, ReconcileStatus.BLOCKED);
		expect(writes).toHaveLength(3);
		observed.set(live, pending);
		await qualify(live);
		const result = await runCdDeploySubcommand(runtime.host, ["rollback"], {
			camp: live,
			reason: "restore prior image",
			format: "json",
		});
		expect(result.ok, JSON.stringify(result)).toBe(true);
		await reconcile(live);
		expect(
			writes.map(({ camp, freight, image }) => [camp, freight, image]),
		).toEqual([
			[stage, one.freightId, image("1")],
			[live, one.freightId, image("1")],
			[live, two.freightId, image("2")],
			[live, one.freightId, image("1")],
		]);
		expect(build).not.toHaveBeenCalled();
	} finally {
		await runtime.close();
	}
});

it("requires a digest-only OCI reference and binds every byte in a multi-file application", () => {
	const member = (value: string) => {
		const entry = Buffer.from(value);
		return {
			spec: {
				schemaVersion: "hobo.application/v1",
				bindle,
				version: "1",
				kind: "oci",
				platform: "linux",
				arch: "x64",
				entry: "image.ref",
				files: ["image.ref"],
			} satisfies ApplicationSpec,
			entry,
			files: new Map([["image.ref", entry]]),
		};
	};
	const pinned = image("a");
	expect(yardArtifact(member(pinned + "\n"))).toEqual({
		image: pinned,
		artifactDigest: `sha256:${"a".repeat(64)}`,
	});
	for (const invalid of [
		"repo:latest",
		pinned.replace("shop@", "shop:latest@"),
		"https://" + pinned,
		"user@" + pinned,
		pinned.replace("/shop@", "/../shop@"),
		pinned + "\nsecond",
		pinned.slice(0, -1),
	]) {
		expect(() => yardArtifact(member(invalid))).toThrow();
	}
	const service = member("binary");
	const bundle = {
		...service,
		spec: {
			...service.spec,
			kind: "service" as const,
			files: ["image.ref", "settings"],
		},
	};
	bundle.files.set("settings", Buffer.from("one"));
	const first = yardArtifact(bundle);
	bundle.files.set("settings", Buffer.from("two"));
	expect(yardArtifact(bundle)).not.toEqual(first);
});
