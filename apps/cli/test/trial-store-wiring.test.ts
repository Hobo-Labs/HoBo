import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as upCommand from "../src/broker-up-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/platform/compose.js";

afterEach(() => vi.restoreAllMocks());

it.each([
	["starts trials in the store the shipped binary passes in", undefined, true],
	["starts none in a store only the host can read", true, false],
] as const)("%s", async (_name, hostOwnsTrialStore, wired) => {
	const project = await mkdtemp(join(tmpdir(), "hobo-trial-store-"));
	onTestFinished(() => rm(project, { recursive: true, force: true }));
	await mkdir(join(project, "src"));
	await writeFile(
		join(project, "src/bindle.mjs"),
		`export default { name: "sample", resources: {}, edges: [] };`,
	);
	const create = vi.spyOn(upCommand, "createBrokerAwareUpCommand");
	const runtime = createDefaultYardRuntime();
	const cli = createComposedHoboCli({
		yardRuntime: runtime,
		requireRealExecution: true,
		...(hostOwnsTrialStore && { hostOwnsTrialStore }),
	});
	await cli.run(["up", "--what-if", "--cwd", project]);
	expect(create).toHaveBeenCalledOnce();
	expect(create.mock.calls[0]?.[0]?.trialRuntime !== undefined).toBe(wired);
	runtime.store.close();
});
