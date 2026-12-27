import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deploymentIdFor } from "@hobo/commands";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createComposedHoboCli } from "../src/cli.js";
import { openHomeRuntime } from "../src/home-runtime.js";
import { createLocalDeploymentDownCommand } from "../src/local-deployment.js";

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
});

const Envelope = z.object({
	code: z.string(),
	status: z.string(),
	data: z.object({
		live: z.array(z.string()).optional(),
		changes: z.object({ summary: z.record(z.string(), z.number()) }).optional(),
		resources: z.json().optional(),
	}),
});
const Reply = z.object({
	id: z.number(),
	result: z.object({ content: z.array(z.object({ text: z.string() })) }),
});

it("shows both programs a cloud deployment recorded in their HoBo home", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-shared-home-"));
	roots.push(root);
	const projectDir = join(root, "shared-app");
	const home = join(root, "home");
	await mkdir(join(projectDir, "src"), { recursive: true });
	await writeFile(join(projectDir, "package.json"), '{"type":"module"}');
	await writeFile(
		join(projectDir, "src/bindle.mjs"),
		`import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
export default bindle("shared-app", {}, (b) => ({ data: b.kv() }));
`,
	);
	const yardRuntime = await openHomeRuntime(home, {});
	const cloud = createComposedHoboCli({ yardRuntime });
	const deployed = await cloud.run(["up", "--json"], { cwd: projectDir });
	expect(deployed.exitCode, deployed.stdout).toBe(0);

	const planned = await cloud.run(["plan", "--json"], { cwd: projectDir });
	expect(planned.exitCode, planned.stdout).toBe(0);
	const cloudPlan = Envelope.parse(JSON.parse(planned.stdout));
	expect(cloudPlan.data.changes?.summary).toMatchObject({
		create: 0,
		"no-op": 1,
	});

	const run = (entry: string, args: readonly string[], input = "") =>
		spawnSync(
			process.execPath,
			[
				fileURLToPath(new URL(`../dist/bin/${entry}.js`, import.meta.url)),
				...args,
			],
			{
				cwd: projectDir,
				env: { PATH: process.env.PATH, HOME: root, HOBO_HOME: home },
				encoding: "utf8",
				input,
			},
		).stdout;
	const verbs = ["status", "plan", "down"];
	const calls = [
		{
			id: 0,
			method: "initialize",
			params: { protocolVersion: "2025-11-25", capabilities: {} },
		},
		...verbs.map((name, index) => ({
			id: index + 1,
			method: "tools/call",
			params: { name, arguments: { cwd: projectDir, args: [] } },
		})),
	];
	const replies = run(
		"hobo-mcp",
		[],
		calls
			.map((call) => `${JSON.stringify({ jsonrpc: "2.0", ...call })}\n`)
			.join(""),
	)
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => Reply.safeParse(JSON.parse(line)).data ?? []);
	const overMcp = verbs.map((_, index) =>
		Envelope.parse(
			JSON.parse(
				replies.find(({ id }) => id === index + 1)?.result.content[0]?.text ??
					"null",
			),
		),
	);
	const overCli = verbs.map((verb) =>
		Envelope.parse(JSON.parse(run("hobo", [verb, "--json"]))),
	);
	for (const [status, plan, down] of [overMcp, overCli]) {
		expect(status?.data.live).toEqual([`yard:${deploymentIdFor(projectDir)}`]);
		expect(plan).toMatchObject({
			status: "ok",
			code: "HOBO_OK",
			data: { resources: [{ name: "data", kind: "kv" }] },
		});
		expect(plan?.data.changes).toBeUndefined();
		expect(down).toMatchObject({
			status: "needs-human",
			code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
			data: { resources: ["data"] },
		});
	}
	await mkdir(join(projectDir, ".hobo"), { recursive: true });
	expect(
		await createLocalDeploymentDownCommand(
			yardRuntime.store,
			undefined,
			async () => "unconfirmed",
		).run({
			args: [],
			verb: "down",
			flags: {},
			context: { cwd: projectDir, projectDir },
			emitProgress: () => undefined,
		}),
	).toMatchObject({
		status: "failed",
		code: "HOBO_LOCAL_CLEANUP_UNCONFIRMED",
		data: { resources: ["data"] },
	});
}, 60_000);
