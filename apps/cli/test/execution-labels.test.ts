import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { componentHostExecution, parseArgv } from "@hobo/commands";
import { expect, it } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import {
	composedExecution,
	createLabelledPlanCommand,
} from "../src/execution.js";

it.each([
	[{ approvedContainers: true }, "local"],
	[{ live: true, fixture: true }, "live"],
	[{ fixture: true }, "simulation"],
	[{ fixture: true, delivery: true }, "unknown"],
	[{}, "emulator"],
] as const)("composes %o as %s", (selected, mode) => {
	const none = {
		approvedContainers: false,
		live: false,
		fixture: false,
		delivery: false,
	};
	expect(composedExecution({ ...none, ...selected }).mode).toBe(mode);
});

it.each([
	["{}", undefined, "Local emulator"],
	["{}", "oci", "Local emulator"],
	['{ runtimes: ["oci"] }', undefined, "Runs on this computer"],
	['{ runtimes: ["oci"] }', "wasmtime", "Runs on this computer"],
])(
	"previews requirements %s beside a compiled %s host as %s in both plan and up",
	async (requirements, compiledHost, label) => {
		const root = await mkdtemp(join(tmpdir(), "hobo-labels-"));
		try {
			const projectDir = join(root, "project");
			await mkdir(join(projectDir, "src"), { recursive: true });
			await writeFile(join(projectDir, "package.json"), '{"type":"module"}');
			await writeFile(
				join(projectDir, "src/bindle.mjs"),
				`import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
export default bindle("labels", ${requirements}, (b) => ({ web: b.kv() }));
`,
			);
			if (compiledHost)
				await writeFile(
					join(projectDir, "hobo.bindle.json"),
					JSON.stringify({
						schema: "hobo.manifest/v1",
						componentHost: { kind: compiledHost, version: "1.0.0" },
						resources: { web: { type: "data.v1", port: "kv" } },
					}),
				);
			const { flags, args: rest } = parseArgv(
				["up", "--what-if", "--home", join(root, "home")],
				{ cwd: projectDir },
			);
			const result = await createBrokerAwareUpCommand({
				env: {},
			}).run({
				context: {
					cwd: projectDir,
					projectDir,
					identity: null,
					clients: { readApi: "local", runtime: "local" },
				},
				flags,
				args: rest,
				verb: "up",
				emitProgress: () => undefined,
			});
			const line = `Preview only, nothing changed. Execution: ${label}.`;
			expect(result.message).toContain(line);
			const planned = await createComposedHoboCli({
				yardRuntime: createDefaultYardRuntime({ dataDir: join(root, "data") }),
				requireRealExecution: true,
			}).run(["plan"], { cwd: projectDir });
			expect(planned.stdout).toContain(line);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

it("validates mode before loading source and labels the host up places on", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-plan-label-"));
	try {
		const projectDir = join(root, "project");
		await mkdir(join(projectDir, "src"), { recursive: true });
		const marker = join(root, "source-loaded");
		await writeFile(
			join(projectDir, "src/bindle.mjs"),
			`import { writeFileSync } from "node:fs";
import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
writeFileSync(${JSON.stringify(marker)}, "loaded");
export default bindle("labels", { runtimes: ["oci"] }, (b) => ({ web: b.kv() }));
`,
		);
		await writeFile(
			join(projectDir, "hobo.bindle.json"),
			JSON.stringify({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasmtime", version: "1.0.0" },
				resources: { sessions: { type: "data.v1", port: "kv" } },
			}),
		);
		const command = createLabelledPlanCommand(
			createDefaultYardRuntime({ dataDir: join(root, "data") }),
			componentHostExecution("local"),
		);
		const plan = (flags: { mode?: string }) =>
			command.run({
				args: [],
				verb: "plan",
				flags,
				context: { cwd: projectDir, projectDir },
				emitProgress: () => undefined,
			});
		expect(await plan({ mode: "invalid" })).toMatchObject({
			code: "HOBO_USAGE",
		});
		expect.soft(existsSync(marker)).toBe(false);
		const planned = await plan({});
		expect(planned.message).toContain(
			"Preview only, nothing changed. Execution: Runs on this computer.",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
