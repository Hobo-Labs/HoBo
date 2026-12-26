import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv } from "@hobo/commands";
import { expect, it } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import { composedExecution } from "../src/execution.js";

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
	["{}", "Local emulator"],
	['{ runtimes: ["oci"] }', "Runs on this computer"],
])("previews requirements %s as %s", async (requirements, label) => {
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
});
