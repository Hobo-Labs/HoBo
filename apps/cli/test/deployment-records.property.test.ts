import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type PromotionRecord,
	PromotionRecordSchema,
	PromotionState,
} from "@hobo/cd-core";
import type { YardRuntime } from "@hobo/commands";
import { DEFAULT_TENANT, deploymentIdFor, parseArgv } from "@hobo/commands";
import { CLOUD_EVENTS, collectStream } from "@hobo/control-plane";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	createDeploymentRecords,
	type DeploymentRecords,
} from "../src/deployment-records.js";
import { deploymentRecordSources } from "../src/deployment-records-adapter.js";
import {
	createDefaultYardRuntime,
	createDriftCommand,
	createInspectCommand,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import {
	clearLocalDeployment,
	readLocalDeployment,
} from "../src/local-deployment.js";
import { createLocalObservationProjections } from "../src/local-observations.js";
import { writeRunningLocalDeployment } from "./helpers/local-deployment-receipt.js";

const BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://registry.example.com/hello-bindle@sha256:abc123",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
		},
	},
};

interface Model {
	local: boolean;
	yard: boolean;
	promoted: Set<string>;
}

interface Real {
	readonly cwd: string;
	readonly deploymentId: string;
	readonly runtime: YardRuntime;
	readonly promotions: PromotionRecord[];
	readonly records: DeploymentRecords;
}

let root = "";

beforeAll(async () => {
	root = await mkdtemp(path.join(tmpdir(), "hobo-deployment-records-"));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

function modelLive(model: Model, real: Real): readonly string[] {
	return [
		...(model.local ? ["local:lease-1"] : []),
		...(model.yard ? [`yard:${real.deploymentId}`] : []),
		...[...model.promoted].map((id) => `promotion:${id}`),
	].sort();
}

async function appendYard(
	real: Real,
	type: string,
	data: JsonObject,
): Promise<void> {
	const stream = `deployment:${real.deploymentId}`;
	const events = await collectStream(real.runtime.store, stream);
	await real.runtime.store.append(
		stream,
		[{ type, data: { deploymentId: real.deploymentId, ...data } }],
		{
			expectedSeq: events.at(-1)?.seq ?? 0,
			actor: { kind: "user", id: "user:property" },
			tenant: DEFAULT_TENANT,
		},
	);
}

class Up implements fc.AsyncCommand<Model, Real> {
	check = () => true;
	async run(model: Model, real: Real) {
		await writeRunningLocalDeployment(real.cwd);
		model.local = true;
	}
	toString = () => "up";
}

class YardDeploy implements fc.AsyncCommand<Model, Real> {
	check = () => true;
	async run(model: Model, real: Real) {
		await appendYard(real, CLOUD_EVENTS.DeploymentImported, {
			bindleHash: "sha256:bindle",
			resources: ["service"],
		});
		model.yard = true;
	}
	toString = () => "yard deploy";
}

class Promote implements fc.AsyncCommand<Model, Real> {
	constructor(readonly id: string) {}
	check = () => true;
	async run(model: Model, real: Real) {
		const at = real.promotions.findIndex((p) => p.promotionId === this.id);
		const promotion = create(PromotionRecordSchema, {
			promotionId: this.id,
			freightId: `freight-${this.id}`,
			targetCampIds: ["prod"],
			state: PromotionState.PROMOTED,
			requestedAt: new Date(
				1_800_000_000_000 + real.promotions.length,
			).toISOString(),
		});
		if (at < 0) real.promotions.push(promotion);
		else real.promotions[at] = promotion;
		model.promoted.add(this.id);
	}
	toString = () => `cd promote ${this.id}`;
}

class Down implements fc.AsyncCommand<Model, Real> {
	check = () => true;
	async run(model: Model, real: Real) {
		const receipt = await readLocalDeployment(real.cwd);
		if (receipt) await clearLocalDeployment(receipt, "down");
		if (model.yard)
			await appendYard(real, CLOUD_EVENTS.ResourceDestroyed, {
				resourceId: "service",
			});
		real.promotions.forEach((promotion, index) => {
			real.promotions[index] = create(PromotionRecordSchema, {
				...promotion,
				state: PromotionState.SUPERSEDED,
			});
		});
		model.local = false;
		model.yard = false;
		model.promoted.clear();
	}
	toString = () => "down";
}

function input(cwd: string, args: readonly string[]) {
	return {
		context: {
			cwd,
			projectDir: cwd,
			identity: null,
			clients: { readApi: "", runtime: "" },
		},
		flags: parseArgv(["inspect", ...args], { cwd }).flags,
		args,
		verb: "inspect",
		emitProgress: () => {},
	};
}

async function viewsAgree(model: Model, real: Real): Promise<void> {
	const expected = modelLive(model, real);
	const inspect = createInspectCommand({ records: real.records });
	const shown = await inspect.run(input(real.cwd, []));
	const graph = await inspect.run(input(real.cwd, ["graph"]));
	const drift = await createDriftCommand({
		runtime: real.runtime,
		records: real.records,
	}).run(input(real.cwd, []));
	const monitoring = createLocalObservationProjections({
		projectDir: real.cwd,
		deploymentId: real.deploymentId,
		now: () => 1_800_000_000_000,
		records: real.records,
	});
	const releases = await monitoring["monitoring-releases"]?.({
		principal: { kind: "user", id: "local-operator" },
		grantVersion: "v",
		tenant: "local",
		subject: "local-operator",
		camp: "local",
		cwd: real.cwd,
		after: 0,
		limit: 500,
		signal: new AbortController().signal,
	});
	expect(shown.data?.live).toEqual(expected);
	expect(graph.data?.live).toEqual(expected);
	expect(drift.data?.live).toEqual(expected);
	expect(releases?.rows.filter((row) => row.state === "healthy")).toHaveLength(
		expected.length,
	);
	expect(shown.data?.found).toBe(
		shown.data?.deployments !== undefined &&
			Array.isArray(shown.data.deployments) &&
			shown.data.deployments.length > 0,
	);
}

it("keeps inspect, inspect graph, drift and monitoring agreed on the live deployments", async () => {
	let project = 0;
	await fc.assert(
		fc.asyncProperty(
			fc.commands(
				[
					fc.constant(new Up()),
					fc.constant(new YardDeploy()),
					fc.constantFrom("p-1", "p-2").map((id) => new Promote(id)),
					fc.constant(new Down()),
				],
				{ maxCommands: 6 },
			),
			async (commands) => {
				project += 1;
				const cwd = path.join(root, `project-${project}`);
				await mkdir(cwd, { recursive: true });
				await writeFile(
					path.join(cwd, "hobo.bindle.json"),
					JSON.stringify(BINDLE),
				);
				const runtime = createDefaultYardRuntime();
				const promotions: PromotionRecord[] = [];
				const real: Real = {
					cwd,
					deploymentId: deploymentIdFor(cwd),
					runtime,
					promotions,
					records: createDeploymentRecords({
						...deploymentRecordSources({ store: runtime.store }),
						promotions: async () => [...promotions],
					}),
				};
				const model: Model = { local: false, yard: false, promoted: new Set() };
				await viewsAgree(model, real);
				for (const command of commands) {
					await command.run(model, real);
					await viewsAgree(model, real);
				}
			},
		),
		{ numRuns: 20 },
	);
}, 120_000);
