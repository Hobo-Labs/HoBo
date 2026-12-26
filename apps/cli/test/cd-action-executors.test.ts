import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { loadTopologyFiles } from "../src/cd-topology.js";

const CAMP = "east/shop";
const Port = z.object({ port: z.number() });

async function temporaryHome() {
	const home = await mkdtemp(join(tmpdir(), "cd-executors-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	return home;
}

async function executor() {
	const calls: { method: string; path: string; action: string }[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		const { action, attempt } = z
			.object({ action: z.string(), attempt: z.number() })
			.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		const path = String(request.url);
		calls.push({ method: String(request.method), path, action });
		response.end(
			JSON.stringify({
				idempotencyKey: path.split("/").at(-1),
				attempt,
				status: "ACTION_EXECUTION_STATUS_SUCCEEDED",
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const { port } = Port.parse(server.address());
	return { calls, endpoint: `http://127.0.0.1:${port}` };
}

it.each([
	{ simulate: false, name: "runs a pipeline task on the declared executor" },
	{ simulate: true, name: "sends nothing to the executor in a simulation" },
])("$name", async ({ simulate }) => {
	const home = await temporaryHome();
	const { calls, endpoint } = await executor();
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: CAMP,
					yardId: "east",
					provider: "hobo-application",
					envType: "staging",
				},
			],
			actionExecutors: [
				{ name: "migrations", endpoint, actions: ["schema.apply"] },
			],
		}),
	);
	const opened = await openCdRuntime({
		env: { HOBO_CD_APPLICATION_TARGETS: join(home, "targets.json") },
		home,
		cwd: home,
		simulate,
		topologyFiles: [topology],
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { host, cd } = opened.value;
	onTestFinished(() => opened.value.close());
	await writeFile(join(home, "index.html"), "hello");
	await writeFile(
		join(home, "app.json"),
		JSON.stringify({
			schemaVersion: "hobo.application/v1",
			bindle: "shop",
			kind: "static",
			arch: "universal",
			platform: "portable",
			entry: "index.html",
			version: "1",
			files: ["index.html"],
		}),
	);
	const run = async (command: string[], flags: Record<string, string>) =>
		runCdDeploySubcommand(host, command, { ...flags, format: "json" });
	const pipeline = async (ref: string) => {
		const file = `${ref}.json`;
		await writeFile(
			join(home, file),
			JSON.stringify({
				schemaVersion: "hobo.cd.pipeline/v1",
				name: "shop",
				bindle: "shop",
				tasks: [
					{
						name: "migrate",
						kind: "HOOK_KIND_ACTION",
						ref,
						waitDeadlineMs: "60000",
					},
				],
				nodes: [
					{
						name: "prod",
						campIds: [CAMP],
						fromSources: ["origin:manifest"],
						hooks: [{ point: "HOOK_POINT_BEFORE_APPLY", task: "migrate" }],
					},
				],
			}),
		);
		const applied = await run(["pipeline", "apply"], { file });
		expect(applied.ok, applied.message).toBe(true);
	};
	const recorded = await run(["build", "record"], { file: "app.json" });
	expect(recorded.ok, recorded.message).toBe(true);
	const [build] = await cd.build.list({});
	if (!build) throw new Error("No release");
	const promote = () =>
		run(["promote", build.alias], {
			camp: CAMP,
			pipeline: "shop",
			node: "prod",
			strategy: "all-at-once",
		});

	await pipeline("schema.drop");
	expect(await promote()).toMatchObject({
		ok: false,
		code: "promotion-action-unsupported",
	});
	expect(calls).toEqual([]);

	await pipeline("schema.apply");
	const promoted = await promote();
	expect(promoted.ok, promoted.message).toBe(true);
	expect(calls).toEqual(
		simulate
			? []
			: [
					{
						method: "PUT",
						path: expect.stringMatching(/^\/executions\/[0-9a-f]{64}$/u),
						action: "schema.apply",
					},
				],
	);
});

it("refuses an executor or action declared by two topology files", async () => {
	const home = await temporaryHome();
	const declare = (file: string, name: string, action: string) =>
		writeFile(
			join(home, file),
			JSON.stringify({
				actionExecutors: [
					{ name, endpoint: "http://127.0.0.1:1", actions: [action] },
				],
			}),
		);
	await declare("one.json", "one", "schema.apply");
	await declare("same-name.json", "one", "other");
	await declare("same-action.json", "two", "schema.apply");
	await declare("two.json", "two", "other");
	const load = (...files: string[]) =>
		loadTopologyFiles(files, { cwd: home, stationId: "local" });
	for (const second of ["same-name.json", "same-action.json"])
		expect(await load("one.json", second)).toMatchObject({
			ok: false,
			code: "cd-topology-invalid",
			message: expect.stringContaining(second),
		});
	expect(await load("one.json", "two.json")).toMatchObject({
		ok: true,
		actionExecutors: [{ name: "one" }, { name: "two" }],
	});
});

it("names the file whose executor declaration is unusable", async () => {
	const home = await temporaryHome();
	await writeFile(
		join(home, "remote.json"),
		JSON.stringify({
			actionExecutors: [
				{
					name: "remote",
					endpoint: "http://executor.example",
					actions: ["schema.apply"],
				},
			],
		}),
	);
	expect(
		await loadTopologyFiles(["remote.json"], {
			cwd: home,
			stationId: "local",
		}),
	).toMatchObject({
		ok: false,
		code: "cd-topology-invalid",
		message: expect.stringContaining("remote.json"),
	});
});

it("refuses executors in the release host's enrolled Yard", async () => {
	const home = await temporaryHome();
	expect(
		await openCdRuntime({
			env: {},
			home,
			cwd: home,
			simulate: false,
			yardEnrollment: {
				station: "local",
				path: join(home, "yard.mjs"),
				importModule: async () => ({
					actionExecutors: [
						{
							name: "local",
							endpoint: "http://127.0.0.1:1",
							actions: ["schema.apply"],
						},
					],
				}),
			},
		}),
	).toMatchObject({
		ok: false,
		reasons: [
			{
				code: "cd-topology-invalid",
				message: "The release host cannot run action executors.",
			},
		],
	});
});
