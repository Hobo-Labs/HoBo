import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { parseArgv } from "@hobo/commands";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { LocalDeploymentReceiptSchema } from "../src/_generated/composition_pb.js";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import type { startLocalDeployment } from "../src/local-deployment.js";
import { createDefaultYardRuntime } from "../src/platform/compose.js";
import { callMcpTool } from "./support/mcp-tool.js";

const Answer = z.object({
	ok: z.boolean(),
	code: z.string(),
	message: z.string(),
	remediation: z.array(z.string()).optional(),
	data: z.looseObject({
		resources: z
			.array(z.object({ name: z.string(), kind: z.string().optional() }))
			.optional(),
	}),
});
const Collected = z.object({
	data: z.object({ manifest: z.record(z.string(), z.json()) }),
});

const mismatch = "hobo.bindle.json does not match the source Bindle";
const otherFile = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: { orders: { type: "data.v1", port: "kv" } },
};

let root = "";
let projectDir = "";
let cli: ReturnType<typeof createComposedHoboCli>;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "hobo-definition-")));
	projectDir = join(root, "project");
	await mkdir(join(projectDir, "src"), { recursive: true });
	await writeFile(join(projectDir, "package.json"), '{"type":"module"}');
	vi.stubEnv("HOBO_HOME", join(root, "home"));
	cli = createComposedHoboCli({
		yardRuntime: createDefaultYardRuntime({ dataDir: join(root, "data") }),
		requireRealExecution: true,
	});
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

const writeSource = () =>
	writeFile(
		join(projectDir, "src/bindle.mjs"),
		`import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
export default bindle("shop", (b) => ({ sessions: b.kv() }));
`,
	);
const writeCompiled = <T>(manifest: T) =>
	writeFile(join(projectDir, "hobo.bindle.json"), JSON.stringify(manifest));

async function ask(...command: string[]) {
	const { stdout } = await cli.run([...command, "--json"], { cwd: projectDir });
	const answer = Answer.parse(JSON.parse(stdout));
	const tool = await callMcpTool(cli, projectDir, command);
	expect(Answer.parse(JSON.parse(tool.text))).toEqual(answer);
	return answer;
}

const sameButForTheCommand = (message: string) =>
	message.replace(/^hobo (?:plan|up(?: --what-if)?)/u, "hobo");

it.each([
	["no compiled file", undefined, false],
	["a compiled file that agrees", "same", false],
	["a compiled file that disagrees", "other", true],
])("plan and up use the source beside %s", async (_name, file, differs) => {
	await writeSource();
	if (file === "same") {
		const { stdout } = await cli.run(["collect", "--json"], {
			cwd: projectDir,
		});
		await writeCompiled(Collected.parse(JSON.parse(stdout)).data.manifest);
	}
	if (file === "other") await writeCompiled(otherFile);

	const plan = await ask("plan");
	const preview = await ask("up", "--what-if");
	expect(plan).toMatchObject({
		ok: true,
		data: { resources: [{ name: "sessions", kind: "kv" }] },
	});
	expect(preview.data.resources).toEqual(plan.data.resources);
	expect(sameButForTheCommand(plan.message)).toBe(
		sameButForTheCommand(preview.message),
	);
	expect(plan.message.includes(mismatch)).toBe(differs);
	expect(plan.message).not.toContain("orders");
});

it("plan and up refuse a compiled file without a source, and the advice works", async () => {
	await writeCompiled(otherFile);
	const plan = await ask("plan");
	const preview = await ask("up", "--what-if");
	const up = await ask("up");
	expect(plan).toMatchObject({
		ok: false,
		code: "HOBO_UP_NO_BINDLE",
		message: expect.stringContaining("not the code to run"),
		remediation: [
			expect.stringContaining("Add src/bindle.ts"),
			expect.not.stringContaining("hobo.bindle.json"),
		],
	});
	for (const refused of [preview, up]) {
		expect(refused.code).toBe(plan.code);
		expect(refused.remediation).toEqual(plan.remediation);
		expect(sameButForTheCommand(refused.message)).toBe(
			sameButForTheCommand(plan.message),
		);
	}

	await writeSource();
	expect(await ask("plan")).toMatchObject({
		ok: true,
		data: { resources: [{ name: "sessions" }] },
	});
});

it("ignores the component host a compiled file was collected for", async () => {
	await writeSource();
	const { stdout } = await cli.run(["collect", "--json"], { cwd: projectDir });
	const { manifest } = Collected.parse(JSON.parse(stdout)).data;
	const componentHost = { kind: "wasmtime", version: "1.0.0" };
	await writeCompiled({ ...manifest, componentHost });
	expect((await ask("plan")).message).not.toContain(mismatch);
});

it("plan names a malformed broker address like up", async () => {
	await writeSource();
	vi.stubEnv("HOBO_BROKER", "nonsense");
	const plan = await ask("plan");
	const preview = await ask("up", "--what-if");
	expect(plan).toMatchObject({
		ok: false,
		code: preview.code,
		message: expect.stringContaining('"nonsense"'),
	});
	expect(sameButForTheCommand(plan.message)).toBe(
		sameButForTheCommand(preview.message),
	);
});

it("plan previews a prebuilt folder without loading its browser code", async () => {
	await rm(join(projectDir, "package.json"));
	await rm(join(projectDir, "src"), { recursive: true });
	await writeFile(join(projectDir, "index.html"), "<h1>Shop</h1>");
	await writeFile(join(projectDir, "app.js"), "document.title = 'Shop';");
	const plan = await ask("plan");
	expect(plan).toMatchObject({
		ok: true,
		message: expect.stringContaining("Would serve 2 files"),
	});
	expect(plan.message).toBe((await ask("up", "--what-if")).message);
});

it("plan leaves a selected remote broker to the planner", async () => {
	await writeSource();
	await writeCompiled(otherFile);
	vi.stubEnv("HOBO_BROKER_URI", "https://broker.example.com");
	const plan = await ask("plan");
	expect(plan.message).toContain("Execution: Not known.");
	expect(plan.message).not.toContain(mismatch);
});

it.each([
	["is absent", undefined, false],
	["disagrees", otherFile, true],
])(
	"a started Bindle runs the source when the compiled file %s",
	async (_name, file, says) => {
		await writeSource();
		if (file) await writeCompiled(file);
		const start = vi.fn<typeof startLocalDeployment>(
			async ({ bindleName, port }) => ({
				reused: false,
				receipt: create(LocalDeploymentReceiptSchema, {
					leaseId: "lease",
					bindleName,
					primaryUrl: `http://127.0.0.1:${port}`,
				}),
			}),
		);
		const { flags, args } = parseArgv(["up", "--home", join(root, "home")], {
			cwd: projectDir,
		});
		const result = await createBrokerAwareUpCommand({
			env: {},
			persistentLocal: true,
			startLocalDeployment: start,
		}).run({
			context: {
				cwd: projectDir,
				projectDir,
				identity: null,
				clients: { readApi: "local", runtime: "local" },
			},
			flags,
			args,
			verb: "up",
			emitProgress: () => undefined,
		});
		expect(result).toMatchObject({ ok: true, status: "deployed" });
		expect(start).toHaveBeenCalledOnce();
		expect(start.mock.calls[0]?.[0].bindleName).toBe("shop");
		expect(result.message?.includes(mismatch)).toBe(says);
	},
);
