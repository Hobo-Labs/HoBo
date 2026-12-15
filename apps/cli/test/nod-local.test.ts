import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv } from "@hobo/commands/argv";
import { nodBuildPlan, nodServerRequirements } from "@hobo/manifest-recipes";
import { afterEach, describe, expect, it } from "vitest";
import { createNodCommand } from "../src/nod-command.js";
import { loadNod, newNod, saveNod } from "../src/nod-journal.js";
import {
	acquireNodModel,
	type NodRunner,
	nodImages,
	requireNodHost,
	verifyNodSource,
} from "../src/nod-local.js";
import { observeNod, stopNod } from "../src/nod-observe.js";

const dirs: string[] = [];
async function folder() {
	const path = await mkdtemp(join(tmpdir(), "nod-"));
	dirs.push(path);
	return path;
}
afterEach(async () => {
	for (const path of dirs.splice(0))
		await rm(path, { recursive: true, force: true });
});
const plan = nodBuildPlan();
const id = (index: number) => index.toString(16).padStart(64, "0");
const image = (index: number) => `sha256:${id(index)}`;
const names = [
	"server",
	"workspace",
	"workspace-network",
	"browser",
	"runtime",
	"postgres",
	"ingress",
	"inference",
	"model-api",
];
const { services } = nodServerRequirements();

function observed(
	mask: number,
	foreign = false,
	missing = false,
	customVolume = false,
) {
	const record = {
		...newNod("auto"),
		server: image(1),
		workspace: image(2),
		browser: image(3),
	};
	const stopped: string[] = [];
	const refs = [
		record.server,
		record.workspace,
		record.workspace,
		record.browser,
		services.runtime.image,
		services.postgres.image,
		services.runtime.image,
		plan.model.id,
		services.runtime.image,
	];
	const run: NodRunner = async (command, args) => {
		if (command !== "docker") throw new Error("Unexpected process");
		if (args[0] === "ps")
			return names.map((name, index) => `${id(index)} ${name}`).join("\n");
		if (args[0] === "volume" && args[1] === "ls")
			return [
				"server-data",
				"postgres-data",
				"workspace-data",
				"browser-data",
				"workspace-tools",
			]
				.slice(missing ? 1 : 0)
				.map((v) => `${record.project}_${v}`)
				.join("\n");
		if (args[0] === "volume" && args[1] === "inspect")
			return `${args.at(-1)} local ${customVolume ? "custom" : "default"}`;
		const key = args.at(-1) ?? "";
		const index = Number.parseInt(key, 16);
		if (args[0] === "inspect") {
			const healthy = (mask & (1 << index)) !== 0;
			const state = stopped.includes(key) || !healthy ? "exited" : "running";
			const health = [1, 4].includes(index) ? "none" : "healthy";
			return `${state} ${health} ${refs[index]} ${refs[index]} ${foreign ? "foreign" : record.project}`;
		}
		if (args[0] === "stop") {
			stopped.push(key);
			return key;
		}
		throw new Error("Unexpected operation");
	};
	return { record, run, stopped };
}

describe("local Nod readiness", () => {
	it("accepts exactly one of 512 possible running service sets", async () => {
		let passed = 0;
		for (let mask = 0; mask < 512; mask++) {
			const { record, run } = observed(mask);
			const { unavailable } = await observeNod(run, record);
			expect(new Set(unavailable)).toEqual(
				new Set(names.filter((_, i) => !(mask & (1 << i)))),
			);
			if (!unavailable.length) passed++;
		}
		expect(passed).toBe(1);
	});
	it("stops only the exact owned containers and fails before mutation on a missing volume or a foreign member", async () => {
		for (const [foreign, missing, custom] of [
			[true, false, false],
			[false, true, false],
			[false, false, true],
		]) {
			const { run, record, stopped } = observed(511, foreign, missing, custom);
			await expect(stopNod(run, record)).rejects.toThrow(/original/u);
			expect(stopped).toEqual([]);
		}
		const { run, record, stopped } = observed(511);
		await stopNod(run, record);
		expect(stopped).toEqual([6, 0, 3, 1, 2, 4, 5, 8, 7].map(id));
	});
	it("keeps the journal durable across intermediate startup states", async () => {
		const file = join(await folder(), "state.sqlite");
		const record = newNod("auto");
		saveNod(file, record);
		record.browser = image(1);
		for (const phase of [
			"preparing",
			"starting",
			"ready",
			"stopped",
		] as const) {
			record.phase = phase;
			saveNod(file, record);
			expect(loadNod(file)).toEqual(record);
		}
		expect(newNod("auto").project).not.toBe(record.project);
	});
	it("refuses wrong revisions, trees, API versions, platforms and compose majors", async () => {
		for (const [rev, tree] of [
			["bad", plan.tree],
			[plan.revision, "bad"],
		]) {
			await expect(
				verifyNodSource(async (_, args) =>
					args.at(-1) === "HEAD" ? rev : tree,
				),
			).rejects.toThrow();
		}
		for (const host of [
			"linux/amd64 1.43",
			"linux/amd64 1.47",
			"windows/amd64 1.48",
			"linux/arm64 1.48",
		]) {
			await expect(
				requireNodHost(async (_, args) =>
					args[0] === "version" ? host : "v2.40.3",
				),
			).rejects.toThrow();
		}
		await expect(
			requireNodHost(async (_, args) =>
				args[0] === "version" ? "linux/amd64 1.48" : "v1.29.2",
			),
		).rejects.toThrow();
	});
	it("refuses a truncated model and a changed image under the same tag", async () => {
		const dir = await folder();
		const path = join(dir, "model.gguf");
		await writeFile(path, "truncated");
		await expect(acquireNodModel(path, dir)).rejects.toThrow(/verified/u);
		const [first] = plan.images;
		const run: NodRunner = async () =>
			JSON.stringify({
				Id: image(2),
				RepoTags: [first.tag],
				Os: "linux",
				Architecture: "amd64",
				Config: {
					Labels: { "org.opencontainers.image.revision": plan.revision },
				},
			});
		await expect(
			nodImages(run, dir, { server: image(1) }, async () => {}),
		).rejects.toThrow(/digest/u);
	});
	it("keeps readiness read-only and redacts unexpected runner failures", async () => {
		const path = await folder();
		const run: NodRunner = async (_, args) => {
			if (args[0] === "version") return "linux/amd64 1.48";
			if (args[0] === "compose") return "2.40.3";
			throw new Error("sensitive diagnostic");
		};
		const command = createNodCommand(undefined, () => run);
		const invoke = (action: string[]) => {
			const { args, flags } = parseArgv(
				["yard", "nod", ...action, "--home", path],
				{ cwd: path },
			);
			return command.run({
				args,
				flags,
				context: {
					clients: { runtime: "stub", readApi: "stub" },
					identity: null,
					projectDir: null,
					cwd: path,
				},
				verb: "yard",
				emitProgress: () => {},
			});
		};
		expect((await invoke([])).status).toBe("host_ready");
		expect((await invoke(["status"])).status).toBe("not_installed");
		expect((await invoke(["stop"])).status).toBe("not_installed");
		const result = await invoke(["start"]);
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toContain("sensitive diagnostic");
	});
});
