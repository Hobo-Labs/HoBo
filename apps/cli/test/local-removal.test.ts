import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import {
	containerProjectIdentity,
	fingerprint,
} from "../src/local-container-plan.js";
import { refuseIncompleteData } from "../src/local-container-restore.js";
import { createLocalDeploymentDownCommand } from "../src/local-deployment.js";
import { lastRemoval, ownerTerminal } from "../src/local-removal.js";

type Item = {
	kind: string;
	name: string;
	id: string;
	project: string;
	approval: string;
};

const unnamed = "d".repeat(64);
const application = `export const localRetained = async ({ hoboHome }) => [{
	item: "2 backups in " + hoboHome,
	custodian: "You",
	deadline: "None",
	charge: "Disk space",
	next: "Delete the folder.",
}];`;

async function installation(
	change: { approval?: object; application?: string } = {},
) {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hobo-local-removal-")),
	);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const projectDir = join(root, "sample");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(join(projectDir, ".hobo"), { recursive: true });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const { id, projectName } = containerProjectIdentity(projectDir);
	const image = `sha256:${fingerprint("image")}`;
	await Promise.all([
		writeFile(
			join(approvals, `${id}.json`),
			JSON.stringify({
				schemaVersion: "hobo.local-containers/v1",
				projectDir,
				composeSha256: "f".repeat(64),
				images: { web: image },
				assets: {},
				files: {},
				secrets: { VAULT: "hex" },
				destination: { adoptedVolumes: ["library"], minFreeDiskMib: 1 },
				...change.approval,
			}),
			{ mode: 0o600 },
		),
		writeFile(
			join(projectDir, ".hobo/local-container-home.json"),
			JSON.stringify(hoboHome),
		),
		writeFile(
			join(projectDir, "application.mjs"),
			change.application ?? application,
		),
		writeFile(
			join(projectDir, "package.json"),
			JSON.stringify({ exports: { "./application": "./application.mjs" } }),
		),
	]);
	const item = (
		kind: string,
		name: string,
		owned: Partial<Item> = {},
	): Item => ({
		kind,
		name: `${projectName}_${name}`,
		id: kind === "volume" ? `${projectName}_${name}` : fingerprint(name),
		project: projectName,
		approval: "",
		...owned,
	});
	const world = {
		objects: [
			item("container", "web", {
				approval: `sha256:${fingerprint("approval")}`,
			}),
			item("container", "borrowed"),
			item("network", "front"),
			item("volume", "data"),
			item("volume", "library"),
			item("volume", "stranger", { project: "" }),
		],
		commands: [] as string[],
		answer: undefined as string | undefined,
		beforeAnswer: () => {},
		beforeRead: () => {},
		failing: new Set<string>(),
		mounted: [] as string[],
	};
	const run = async (args: readonly string[]) => {
		if (world.failing.has("engine")) throw new Error("the engine timed out");
		if (args[0] === "ps") world.beforeRead();
		if (args[0] === "image") return image;
		if (args[0] === "inspect")
			return args.includes(fingerprint("web"))
				? world.mounted.join("\n")
				: [...world.mounted, "e".repeat(64)].join("\n");
		if (args.includes("dangling=true"))
			return world.objects.some(({ kind }) => kind === "container")
				? ""
				: world.objects
						.filter(({ id, kind }) => kind === "volume" && id === unnamed)
						.map(({ id }) => id)
						.join("\n");
		const verb = ["ps", "rm", "stop"].includes(args[0] ?? "");
		const kind = verb ? "container" : (args[0] ?? "");
		if (args[0] === "stop") {
			world.commands.push("stop");
			return "";
		}
		if (args.includes("rm")) {
			world.commands.push(`rm ${kind}`);
			if (world.failing.has(kind)) throw new Error("the engine timed out");
			world.objects = world.objects.filter(
				(entry) => entry.kind !== kind || !args.includes(entry.id),
			);
			return "";
		}
		const found = world.objects.filter(
			(entry) =>
				entry.kind === kind &&
				(entry.id !== unnamed || args.join(" ") === "volume ls --quiet"),
		);
		return found
			.map((entry) =>
				args.includes("--quiet")
					? entry.id
					: JSON.stringify({ ...entry, trial: "" }),
			)
			.join("\n");
	};
	const store = createRuntimeLocalEventStore({
		dataDir: join(root, "events"),
	});
	onTestFinished(() => store.close());
	const down = (
		flags: { whatIf?: boolean; recovery?: string[] } = {},
		interactive = true,
	) =>
		createLocalDeploymentDownCommand(
			store,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				run,
				terminal: {
					interactive,
					write: () => undefined,
					question: async (text) => {
						world.beforeAnswer();
						return world.answer ?? /"([^"]+)"/u.exec(text)?.[1] ?? "";
					},
				},
			},
		).run({
			args: [],
			verb: "down",
			flags: { ...flags, delete: true },
			context: { cwd: projectDir, projectDir },
			emitProgress: () => undefined,
		});
	return { down, hoboHome, id, item, projectName, world };
}

it("deletes only what HoBo created, names what stays and deletes nothing on a replay", async () => {
	const { down, projectName, world } = await installation();
	const kept = [
		{ item: `container ${projectName}_borrowed, which HoBo did not create` },
		{ item: `volume ${projectName}_library, which HoBo did not create` },
		{ item: `volume ${projectName}_stranger, which HoBo did not create` },
		{ item: expect.stringMatching(/^2 backups in .*home$/u) },
		{ item: "1 Docker image this installation was approved with" },
		{ item: expect.stringMatching(/^Entries that start with HOBO_/u) },
		{ item: expect.stringContaining("history of this installation") },
		{ item: "Provider records and accounts you connected separately" },
	];
	await expect(down({ whatIf: true }, false)).resolves.toMatchObject({
		ok: true,
		message: expect.stringContaining(
			"Preview only, nothing changed. Execution: Runs on this computer.",
		),
		data: {
			execution: { mode: "local", availability: "available" },
			wouldDelete: [
				`container ${projectName}_web`,
				`network ${projectName}_front`,
				`volume ${projectName}_data`,
			],
			wouldKeep: kept,
		},
	});
	expect(world.commands).toEqual([]);
	await expect(down()).resolves.toMatchObject({
		ok: true,
		status: "destroyed",
		data: {
			execution: { mode: "local", availability: "available" },
			remaining: [],
			kept,
		},
	});
	expect(world.objects.map(({ name }) => name)).toEqual([
		`${projectName}_borrowed`,
		`${projectName}_library`,
		`${projectName}_stranger`,
	]);
	const done = world.commands.splice(0);
	expect(done).toEqual(["stop", "rm container", "rm network", "rm volume"]);
	await expect(down({}, false)).resolves.toMatchObject({
		ok: true,
		data: { deleted: [], remaining: [], kept },
	});
	await expect(down({ whatIf: true })).resolves.toMatchObject({
		status: "ok",
		data: { whatIf: true, wouldDelete: [] },
	});
	expect(world.commands).toEqual([]);
});

it("deletes nothing without the owner's answer to the list that was shown", async () => {
	const { down, item, world } = await installation();
	await expect(down({}, false)).resolves.toMatchObject({
		code: "HOBO_LOCAL_DELETE_UNCONFIRMED",
		data: { inventoryRef: expect.any(String) },
	});
	for (const answer of ["", "yes", "delete sample"]) {
		world.answer = answer;
		await expect(down()).resolves.toMatchObject({
			code: "HOBO_LOCAL_DELETE_UNCONFIRMED",
		});
	}
	world.answer = undefined;
	world.beforeAnswer = () => {
		world.objects.push(item("volume", "new"));
		world.beforeAnswer = () => {};
	};
	await expect(down()).resolves.toMatchObject({
		code: "HOBO_LOCAL_DELETE_CHANGED",
	});
	await expect(down({ recovery: ["data=waiver:none"] })).resolves.toMatchObject(
		{ code: "HOBO_USAGE" },
	);
	expect(world.commands).toEqual([]);
});

it.each([
	["a volume that Docker does not remove in time", "volume", ["data"]],
	["a container that Docker does not remove in time", "container", ["web"]],
])(
	"keeps the deletion pending for %s and finishes it on the next run",
	async (_case, kind, left) => {
		const { down, hoboHome, id, projectName, world } = await installation();
		const starts = () => refuseIncompleteData(hoboHome, id);
		world.failing.add(kind);
		await expect(down()).resolves.toMatchObject({
			ok: false,
			status: "needs-human",
			code: "HOBO_LOCAL_DELETE_PENDING",
			message: expect.stringContaining("Still here:"),
			remediation: [expect.stringContaining("run `hobo down --delete` again")],
			data: {
				remaining: left.map((name) => `${kind} ${projectName}_${name}`),
			},
		});
		expect(starts).toThrow("some of its data can already be gone");
		world.failing.clear();
		await expect(down()).resolves.toMatchObject({
			ok: true,
			data: {
				deleted: left.map((name) => `${kind} ${projectName}_${name}`),
				remaining: [],
			},
		});
		expect(starts).not.toThrow();
	},
);

it("records a deletion that the owner finished in Docker", async () => {
	const { down, hoboHome, id, world } = await installation();
	world.failing.add("volume");
	await expect(down()).resolves.toMatchObject({
		code: "HOBO_LOCAL_DELETE_PENDING",
	});
	expect(await lastRemoval(hoboHome, id)).toBeUndefined();
	world.objects = [];
	await expect(down()).resolves.toMatchObject({ ok: true });
	expect(await lastRemoval(hoboHome, id)).toBeGreaterThan(0);
});

it("finishes deleting a volume without a name after its container is gone", async () => {
	const { down, item, world } = await installation();
	world.objects.push(item("volume", "", { id: unnamed }));
	world.mounted = [unnamed];
	world.failing.add("volume");
	const volume = `volume ${unnamed} (created with a container)`;
	await expect(down()).resolves.toMatchObject({
		code: "HOBO_LOCAL_DELETE_PENDING",
		data: { remaining: expect.arrayContaining([volume]) },
	});
	expect(world.objects.some(({ id }) => id === fingerprint("web"))).toBe(false);
	world.failing.clear();
	await expect(down()).resolves.toMatchObject({
		ok: true,
		data: { deleted: expect.arrayContaining([volume]), remaining: [] },
	});
	expect(world.objects.some(({ id }) => id === unnamed)).toBe(false);
});

it("says when a volume without a name can still hold data of a stopped app", async () => {
	const { down, item, world } = await installation();
	world.objects = [item("volume", "", { id: unnamed })];
	await expect(down()).resolves.toMatchObject({
		ok: true,
		data: {
			deleted: [],
			kept: [
				{ item: expect.stringContaining("1 unnamed Docker volume") },
				{},
				{},
				{},
				{},
				{},
			],
		},
	});
	expect(world.objects).toHaveLength(1);
});

it("reports a deletion it cannot check as pending, never as done", async () => {
	const { down, world } = await installation();
	let asked = false;
	world.beforeAnswer = () => {
		asked = true;
	};
	const push = world.commands.push.bind(world.commands);
	world.commands.push = (...entries) => {
		if (entries.includes("rm container")) world.failing.add("engine");
		return push(...entries);
	};
	await expect(down()).resolves.toMatchObject({
		ok: false,
		code: "HOBO_LOCAL_DELETE_PENDING",
		message: expect.stringContaining("could not check whether these are gone"),
	});
	expect(asked).toBe(true);
	await expect(down()).resolves.toMatchObject({
		ok: false,
		code: "HOBO_LOCAL_DELETE_UNREADABLE",
	});
});

it("stops nothing when the list changes after the owner's answer was checked", async () => {
	const { down, hoboHome, id, item, world } = await installation();
	const pending = join(hoboHome, "local-containers", `${id}.removal.json`);
	let reads = 0;
	world.beforeAnswer = () => {
		reads = 0;
		world.beforeRead = () => {
			if (++reads === 2) world.objects.push(item("volume", "new"));
		};
	};
	await expect(down()).resolves.toMatchObject({
		code: "HOBO_LOCAL_DELETE_CHANGED",
	});
	expect(world.commands).toEqual([]);
	expect(existsSync(pending)).toBe(false);
});

it("names data that neither HoBo nor the app can list", async () => {
	const { down } = await installation({
		approval: { socketService: "web" },
		application: "export {};",
	});
	await expect(down()).resolves.toMatchObject({
		ok: true,
		data: {
			kept: expect.arrayContaining([
				expect.objectContaining({
					item: expect.stringContaining("service web created itself"),
				}),
				expect.objectContaining({
					item: expect.stringContaining("The app does not list them"),
				}),
			]),
		},
	});
});

it.each([
	["lets a new install start when no data is left", [], false],
	["still blocks a start on adopted data", ["library"], true],
])(
	"after a deletion during an unfinished restore, %s",
	async (_case, adoptedVolumes, blocked) => {
		const { down, hoboHome, id } = await installation({
			approval: { destination: { adoptedVolumes, minFreeDiskMib: 1 } },
		});
		const marker = join(hoboHome, "local-containers", `${id}.restoring`);
		await writeFile(marker, "");
		await expect(down()).resolves.toMatchObject({ ok: true });
		expect(existsSync(marker)).toBe(blocked);
	},
);

it("takes no answer from an agent session, however it identifies itself", () => {
	const terminal = [process.stdin, process.stderr].map((stream) => ({
		stream,
		was: stream.isTTY,
	}));
	onTestFinished(() => {
		for (const { stream, was } of terminal) stream.isTTY = was;
	});
	for (const { stream } of terminal) stream.isTTY = true;
	expect(ownerTerminal({}).interactive).toBe(true);
	for (const name of [
		"HOBO_AGENT_ID",
		"HOBO_AGENT_SVID",
		"SPIFFE_ENDPOINT_SOCKET",
	])
		expect(ownerTerminal({ [name]: "worker" }).interactive).toBe(false);
});

it("labels a down preview even without a recorded deployment or Yard", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-no-deployment-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const store = createRuntimeLocalEventStore({ dataDir: join(root, "events") });
	onTestFinished(() => store.close());
	const result = await createLocalDeploymentDownCommand(store).run({
		args: [],
		verb: "down",
		flags: { whatIf: true },
		context: { cwd: root, projectDir: root },
		emitProgress: () => undefined,
	});
	expect(result).toMatchObject({
		ok: true,
		status: "not_deployed",
		message: expect.stringContaining(
			"Preview only, nothing changed. Execution: Not known.",
		),
		data: { whatIf: true, execution: { mode: "unknown" } },
	});
});
